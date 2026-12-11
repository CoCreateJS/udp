import dgram from 'node:dgram';
import os from 'node:os';
import { lookup } from 'node:dns/promises';
import { serverIdentity } from '@cocreate/utils';

const DEFAULT_CONFIG = {
    enabled: true,
    proxy: { timeout: 30000, filter: { query: { 'primary.status': 'running' }, sort: [{ key: 'uuid', direction: 'asc' }], limit: 0 } }
};

function getRouteAddress(type, host) {
    return new Promise(resolve => {
        const socket = dgram.createSocket(type);
        const finish = address => {
            socket.off('error', onError);
            try { socket.close(); } catch {}
            resolve(address);
        };
        const onError = () => finish(null);
        socket.once('error', onError);
        try {
            socket.connect(53, host, () => {
                const { address } = socket.address();
                finish(address === '::' || address === '0.0.0.0' ? null : address);
            });
        }
        catch { finish(null); }
    });
}

function getUnambiguousLocalIP() {
    const addresses = Object.values(os.networkInterfaces()).flat()
        .filter(info => !info.internal &&
            (info.family === 'IPv4' || info.family === 4 ||
                (info.family === 'IPv6' || info.family === 6) &&
                !info.address.toLowerCase().startsWith('fe80:')))
        .map(info => info.address);
    return new Set(addresses).size === 1 ? addresses[0] : null;
}

async function loadPeers(server, filter) {
    const response = await server.db.execute({ execute: 'db.object.read', array: 'servers', filter,
        organizationId: server.organizationId, host: server.host });
    return (response?.object || []).filter(peer => serverIdentity(peer) && serverIdentity(peer) !== server.id && peer.ip &&
        !peer.state?.isDNS && !peer.state?.isProxy).map(peer => peer.ip);
}

/** Initialize native UDP sockets and make them available by port on server.udp. */
async function init(server) {
    if (!server) throw new TypeError('UDP.init requires a server instance.');
    server.bindIp = server.bindIp || process.env.BIND_IP ||
        await getRouteAddress('udp4', '1.1.1.1') ||
        await getRouteAddress('udp6', '2606:4700:4700::1111') ||
        getUnambiguousLocalIP();
    const configuredProxy = server.config?.get?.('isProxy');
    if (server.isProxy == null && configuredProxy != null)
        server.isProxy = configuredProxy === true || configuredProxy === 'true';
    const config = { ...DEFAULT_CONFIG, ...server.config?.get?.('udp') };
    const enabled = (server.isWorker ?? true) && config.enabled !== false;
    const api = { config, enabled };
    if (!enabled) return api;
    Object.assign(api, { createServer, send });
    const sockets = new Set();
    const temporarySockets = new Set();
    const associations = new Map();
    const creatingFlows = new Map();
    let closing = false;
    let cordoned = false;
    let peerCursor = 0;

    const onCordon = ({ value }) => { cordoned = Boolean(value); };
    if (typeof server.on === 'function') server.on('state.cordon', onCordon);

    function send({ host, port, message, timeout = 5000 } = {}) {
        if (closing) return Promise.reject(new Error('UDP module is closing.'));
        if (typeof host !== 'string' || !host.trim()) return Promise.reject(new TypeError('UDP destination host is required.'));
        const destinationPort = Number(port);
        if (!Number.isInteger(destinationPort) || destinationPort < 1 || destinationPort > 65535)
            return Promise.reject(new RangeError('UDP destination port must be from 1 to 65535.'));
        const timeoutMs = Number(timeout);
        if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return Promise.reject(new RangeError('UDP timeout must be positive.'));
        if (!Buffer.isBuffer(message) && !(message instanceof Uint8Array))
            return Promise.reject(new TypeError('UDP message must be a Buffer or Uint8Array.'));
        const payload = Buffer.from(message);

        return lookup(host.trim(), { all: true, verbatim: true }).then(addresses => new Promise((resolve, reject) => {
            if (closing) return reject(new Error('UDP module is closing.'));
            const destination = addresses[0];
            if (!destination) return reject(new Error(`UDP destination ${host} did not resolve to an IP address.`));
            const socket = dgram.createSocket(destination.family === 6 ? 'udp6' : 'udp4');
            temporarySockets.add(socket);
            let settled = false;
            const finish = (error, response) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                socket.off('message', onMessage);
                socket.off('error', onError);
                socket.off('close', onClose);
                temporarySockets.delete(socket);
                try { socket.close(); } catch {}
                if (error) reject(error);
                else resolve(response);
            };
            const onMessage = (response, remote) => {
                const remoteAddress = remote.address.toLowerCase().replace(/^::ffff:/, '');
                const expectedAddress = destination.address.toLowerCase().replace(/^::ffff:/, '');
                if (remote.port !== destinationPort || remoteAddress !== expectedAddress) return;
                finish(null, Buffer.from(response));
            };
            const onError = error => finish(error);
            const onClose = () => finish(new Error('UDP socket closed before a response arrived.'));
            const timer = setTimeout(() => finish(Object.assign(new Error(`UDP request to ${host}:${destinationPort} timed out.`), { code: 'ETIMEDOUT' })), timeoutMs);
            timer.unref?.();
            socket.on('message', onMessage);
            socket.once('error', onError);
            socket.once('close', onClose);
            try {
                socket.connect(destinationPort, destination.address, () => {
                    socket.send(payload, error => { if (error) finish(error); });
                });
            } catch (error) { finish(error); }
        }));
    }

    function createServer(port, options = {}) {
        const key = Number(port);
        if (!Number.isInteger(key) || key < 0 || key > 65535) throw new RangeError('UDP port must be an integer from 0 to 65535.');
        if (Object.hasOwn(api, key)) throw new Error(`UDP socket already registered for port ${key}.`);
        const socketOptions = typeof options === 'string' ? options : { type: options.type || 'udp4', ...options };
        const socket = dgram.createSocket(socketOptions);
        sockets.add(socket);
        Object.defineProperty(api, key, { value: socket, enumerable: true, configurable: true });
        const nativeEmit = socket.emit;
        socket.emit = function (event, ...args) {
            if (event === 'message' && cordoned) return true;
            if (event === 'message' && (server.isProxy === true || (server.isProxy !== false && server.state?.isProxy))) {
                void forward(socket, args[0], args[1], key).catch(error => server.emit?.('udpError', error));
                return true;
            }
            return nativeEmit.call(this, event, ...args);
        };
        socket.once('close', () => { sockets.delete(socket); delete api[key]; });
        socket.on('error', error => server.emit?.('udpError', error));
        return socket;
    }

    async function forward(listener, packet, client, port) {
        const endpoint = `${port}|${client.address}|${client.port}|${client.family}`;
        let flow = associations.get(endpoint);
        if (!flow) {
            let creating = creatingFlows.get(endpoint);
            if (!creating) {
                creating = (async () => {
                    const config = await server.config?.query?.('udp');
                    const proxy = { ...DEFAULT_CONFIG.proxy, ...(config?.proxy || {}) };
                    const peers = await loadPeers(server, proxy.filter);
                    if (!peers.length || closing) return null;
                    const upstream = dgram.createSocket({ type: client.family === 'IPv6' ? 'udp6' : 'udp4', reuseAddr: true });
                    flow = { upstream, listener, client, timer: null };
                    associations.set(endpoint, flow);
                    upstream.on('message', response => listener.send(response, client.port, client.address, error => {
                        if (error) server.emit?.('udpError', error);
                    }));
                    upstream.on('error', error => server.emit?.('udpError', error));
                    const timeout = Number(proxy.timeout) || 30000;
                    const release = () => {
                        if (associations.get(endpoint) !== flow) return;
                        associations.delete(endpoint);
                        try { upstream.close(); } catch {}
                    };
                    flow.release = release;
                    flow.touch = () => { clearTimeout(flow.timer); flow.timer = setTimeout(release, timeout); flow.timer.unref?.(); };
                    flow.touch();
                    try {
                        await new Promise((resolve, reject) => {
                            upstream.once('error', reject);
                            upstream.bind(0, () => { upstream.off('error', reject); resolve(); });
                        });
                    } catch (error) { release(); throw error; }
                    flow.peer = peers[peerCursor++ % peers.length];
                    return flow;
                })();
                creatingFlows.set(endpoint, creating);
            }
            try { flow = await creating; }
            finally { if (creatingFlows.get(endpoint) === creating) creatingFlows.delete(endpoint); }
            if (!flow) return;
        }
        flow.touch();
        flow.upstream.send(packet, port, flow.peer, error => { if (error) server.emit?.('udpError', error); });
    }

    server.udp = api;
    const close = () => {
        closing = true;
        if (typeof server.off === 'function') server.off('state.cordon', onCordon);
        for (const flow of associations.values()) { clearTimeout(flow.timer); try { flow.upstream.close(); } catch {} }
        associations.clear();
        for (const socket of temporarySockets) { try { socket.close(); } catch {} }
        return Promise.all([...sockets].map(socket => new Promise(resolve => {
            if (socket.closed) return resolve();
            try { socket.close(resolve); } catch { resolve(); }
        })));
    };
    api.close = close;
    (server.shutdownHandlers ??= new Set()).add(close);
    return api;
}

export default { init };
