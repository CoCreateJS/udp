import { dotNotationToObject } from '@cocreate/utils';
import { isIP } from 'node:net';
import dgram from 'node:dgram';
import os from 'node:os';
import { lookup } from 'node:dns/promises';

const DEFAULT_CONFIG = {
    enabled: true,
    timeout: 30000,
    proxy: [
        { execute: 'db.object.read', array: 'servers', filter: {
            query: { uuid: '$server.id', 'state.isProxy': false, 'primary.status': 'running' }, limit: 1
        } },
        { execute: 'db.object.read', array: 'servers', filter: {
            query: { 'state.isProxy': false, 'primary.status': 'running' },
            sort: [{ key: 'uuid', direction: 'asc' }], limit: 0
        } }
    ]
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

async function resolveConfig(server, config) {
    const dynamic = await server.config?.query?.('udp');
    const combined = dotNotationToObject(dynamic || {}, structuredClone(config));
    if (typeof server.evaluate !== 'function') throw new Error('UDP routing requires Evaluate.');
    return server.evaluate({ executeAST: combined });
}

async function* destinations(server, proxy) {
    if (!Array.isArray(proxy)) throw new TypeError('UDP proxy configuration must be an array.');
    for (const query of proxy) {
        if (!query || typeof query !== 'object' || Array.isArray(query))
            throw new TypeError('UDP proxy query must be an execution envelope.');
        const response = await server.db.execute(query);
        if (response?.success === false || response?.error?.length) throw new Error('UDP routing query failed.');
        const rows = Array.isArray(response?.object) ? response.object : [response?.object];
        for (const row of rows) if (row && typeof row === 'object') yield row;
    }
}

/** Initialize native UDP sockets and make them available by port on server.udp. */
async function init(server) {
    if (!server) throw new TypeError('UDP.init requires a server instance.');
    server.bindIp = server.bindIp || process.env.BIND_IP ||
        await getRouteAddress('udp4', '1.1.1.1') ||
        await getRouteAddress('udp6', '2606:4700:4700::1111') ||
        getUnambiguousLocalIP();
    const config = dotNotationToObject(structuredClone(server.config?.get?.('udp') || {}), structuredClone(DEFAULT_CONFIG));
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
            if (event === 'message') {
                void forward(socket, args[0], args[1], key, nativeEmit).catch(error => server.emit?.('udpError', error));
                return true;
            }
            return nativeEmit.call(this, event, ...args);
        };
        socket.once('close', () => {
            sockets.delete(socket);
            delete api[key];
            for (const flow of associations.values()) if (flow.listener === socket) flow.release();
        });
        socket.on('error', error => server.emit?.('udpError', error));
        return socket;
    }

    async function forward(listener, packet, client, port, nativeEmit) {
        const endpoint = `${port}|${client.address}|${client.port}|${client.family}`;
        if (closing || cordoned || !sockets.has(listener)) return;
        let flow = associations.get(endpoint);
        // On recovery, new datagrams use the routing policy again.
        if (flow && !server.state?.isProxy) flow = undefined;
        if (!flow) {
            let creating = creatingFlows.get(endpoint);
            if (!creating) {
                creating = (async () => {
                    const policy = await resolveConfig(server, config);
                    for await (const destination of destinations(server, policy.proxy)) {
                        if (closing || cordoned || !sockets.has(listener)) return null;
                        if (destination.uuid === server.id) {
                            if (!server.state?.isProxy) return { local: true };
                            continue;
                        }
                        const family = isIP(destination.ip);
                        if (!destination.uuid || !family) continue;
                        const existing = associations.get(endpoint);
                        if (existing && existing.peer === destination.ip) return existing;
                        const upstream = dgram.createSocket(family === 6 ? 'udp6' : 'udp4');
                        const candidate = { upstream, listener, client, peer: destination.ip, timer: null };
                        const timeout = Number(policy.timeout) || 30000;
                        candidate.release = () => {
                            clearTimeout(candidate.timer);
                            if (associations.get(endpoint) === candidate) associations.delete(endpoint);
                            try { upstream.close(); } catch {}
                        };
                        candidate.touch = () => {
                            clearTimeout(candidate.timer);
                            candidate.timer = setTimeout(candidate.release, timeout);
                            candidate.timer.unref?.();
                        };
                        upstream.on('message', response => {
                            if (!closing && sockets.has(listener)) listener.send(response, client.port, client.address, error => {
                                if (error) server.emit?.('udpError', error);
                            });
                        });
                        upstream.on('error', error => {
                            candidate.release();
                            server.emit?.('udpError', error);
                        });
                        try {
                            await new Promise((resolve, reject) => {
                                upstream.once('error', reject);
                                upstream.connect(port, destination.ip, () => {
                                    upstream.off('error', reject);
                                    resolve();
                                });
                            });
                        } catch { candidate.release(); continue; }
                        if (closing || cordoned || !sockets.has(listener)) {
                            candidate.release();
                            return null;
                        }
                        existing?.release();
                        associations.set(endpoint, candidate);
                        candidate.touch();
                        return candidate;
                    }
                    return null;
                })();
                creatingFlows.set(endpoint, creating);
            }
            try { flow = await creating; }
            finally { if (creatingFlows.get(endpoint) === creating) creatingFlows.delete(endpoint); }
        }
        if (!flow || closing || cordoned || !sockets.has(listener)) return;
        if (flow.local) {
            if (!server.state?.isProxy) nativeEmit.call(listener, 'message', packet, client);
            return;
        }
        flow.touch();
        flow.upstream.send(packet, error => { if (error) server.emit?.('udpError', error); });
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
