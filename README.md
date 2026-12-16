# CoCreate UDP

`@cocreate/udp` exposes native Node.js UDP sockets on `server.udp`, keyed by port. Initialization exposes the API; consuming modules choose ports, create sockets, attach handlers, and bind them.

```js
server.udp.createServer(443, { type: 'udp6', ipv6Only: false });
server.udp[443].on('message', (message, remote) => {});
server.udp[443].bind(443);
```

Socket creation does not bind. Native `dgram` socket options, methods, properties, and events are available on the registered socket, including `udp4` and `udp6` options.

`send()` sends a binary datagram from an isolated temporary socket and resolves with the binary response. Each call has an independent socket and timeout, so concurrent requests cannot consume each other's responses.

```js
const response = await server.udp.send({
  host: '192.0.2.53',
  port: 53,
  message: dnsPacket,
  timeout: 3000
});
```

When `udp.proxy` contains ordered database query envelopes, the module forwards datagrams to eligible peers and associates each client endpoint with an upstream socket. Responses return to that endpoint. With no proxy queries, or no eligible destination, a non-proxy server handles the datagram locally. A proxy-state server drops datagrams when it has no eligible destination. `udp.timeout` controls flow inactivity cleanup (default 30 seconds).

The UDP module registers shutdown cleanup for all its sockets, including sockets created later by consumers. DNS is a consumer and registers its own port 53 socket and DNS message handler.

## Development

Run `npm test` for the UDP module tests and `npm run build` to create the Node.js bundle.
