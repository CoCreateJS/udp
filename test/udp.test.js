import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { EventEmitter } from 'node:events';
import { once } from 'node:events';
import test from 'node:test';
import UDP from '../src/index.js';

test('creates native UDP sockets by port without binding them', async () => {
    const server = { config: { get: key => key === 'ports' ? {} : {} }, shutdownHandlers: new Set() };
    const udp = await UDP.init(server);
    assert.deepEqual(Object.keys(udp).filter(key => /^\d+$/.test(key)), [], 'init creates no port listeners');
    const socket = udp.createServer(0, { type: 'udp6', ipv6Only: true });
    assert.equal(server.udp[0], socket);
    assert.equal(typeof socket.bind, 'function');
    assert.throws(() => socket.address());
    await udp.close();
});

test('creates and binds a UDP socket explicitly', async () => {
    const server = { config: { get: () => ({}) }, shutdownHandlers: new Set() };
    const udp = await UDP.init(server);
    const socket = udp.createServer(0, { type: 'udp4' });
    socket.bind(0, '127.0.0.1');
    await once(socket, 'listening');
    assert.equal(socket.address().address, '127.0.0.1');
    await udp.close();
});

test('local socket dispatch uses native UDP message events', async () => {
    let dbQueries = 0;
    const server = Object.assign(new EventEmitter(), {
        id: 'udp-test-server', state: { isProxy: false }, shutdownHandlers: new Set(),
        config: { get: () => ({}), query: async () => ({}) },
        db: { async execute() { dbQueries++; return { object: [{ uuid: 'udp-test-server' }] }; } },
        evaluate: async ({ executeAST }) => executeAST
    });
    const udp = await UDP.init(server);
    const socket = udp.createServer(0);
    socket.bind(0, '127.0.0.1');
    await once(socket, 'listening');
    const received = once(socket, 'message');
    const sender = dgram.createSocket('udp4');
    sender.send(Buffer.from('payload'), socket.address().port, '127.0.0.1');
    const [message] = await received;
    assert.equal(message.toString(), 'payload');
    assert.equal(dbQueries, 0, 'no proxy query is executed without proxy config');
    sender.close();
    await udp.close();
});

test('configured proxy queries are used before local UDP dispatch', async () => {
    let dbQueries = 0;
    const proxy = [{ execute: 'db.object.read', array: 'servers' }];
    const server = Object.assign(new EventEmitter(), {
        id: 'udp-proxy-test-server', state: { isProxy: false }, shutdownHandlers: new Set(),
        config: { get: key => key === 'udp' ? { proxy } : {}, query: async () => ({}) },
        db: { async execute(query) {
            dbQueries++;
            assert.deepEqual(query, proxy[0]);
            return { object: [{ uuid: 'udp-proxy-test-server' }] };
        } },
        evaluate: async ({ executeAST }) => executeAST
    });
    const udp = await UDP.init(server);
    const socket = udp.createServer(0);
    socket.bind(0, '127.0.0.1');
    await once(socket, 'listening');
    const received = once(socket, 'message');
    const sender = dgram.createSocket('udp4');
    sender.send(Buffer.from('proxied-payload'), socket.address().port, '127.0.0.1');
    const [message] = await received;
    assert.equal(message.toString(), 'proxied-payload');
    assert.equal(dbQueries, 1, 'configured proxy query executes once for the client flow');
    sender.close();
    await udp.close();
});

test('send returns binary responses for concurrent isolated requests', async () => {
    const upstream = dgram.createSocket('udp4');
    upstream.on('message', (message, remote) => upstream.send(Buffer.concat([message, Buffer.from([0, 255])]), remote.port, remote.address));
    upstream.bind(0, '127.0.0.1');
    await once(upstream, 'listening');
    const udp = await UDP.init({ shutdownHandlers: new Set() });
    const messages = [Buffer.from([0, 1, 255]), Buffer.from([128, 0, 64])];
    const responses = await Promise.all(messages.map(message => udp.send({
        host: '127.0.0.1', port: upstream.address().port, message, timeout: 1000
    })));
    assert.deepEqual(responses, messages.map(message => Buffer.concat([message, Buffer.from([0, 255])])));
    await udp.close();
    await new Promise(resolve => upstream.close(resolve));
});

test('send rejects when no response arrives before the timeout', async () => {
    const probe = dgram.createSocket('udp4');
    probe.bind(0, '127.0.0.1');
    await once(probe, 'listening');
    const port = probe.address().port;
    await new Promise(resolve => probe.close(resolve));
    const udp = await UDP.init({ shutdownHandlers: new Set() });
    await assert.rejects(udp.send({ host: '127.0.0.1', port, message: Buffer.from('query'), timeout: 25 }),
        error => ['ETIMEDOUT', 'ECONNREFUSED'].includes(error.code));
    await udp.close();
});
