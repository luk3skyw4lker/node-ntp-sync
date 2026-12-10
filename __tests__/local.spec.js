const dgram = require('dgram');
const { Client, Server } = require('../index');

const NTP_DELTA = 2208988800;

function writeTimestamp(buffer, offset, unixSeconds) {
	const ntp = unixSeconds + NTP_DELTA;
	const seconds = Math.floor(ntp);
	buffer.writeUInt32BE(seconds >>> 0, offset);
	buffer.writeUInt32BE(Math.floor((ntp - seconds) * 2 ** 32) >>> 0, offset + 4);
}

// Builds a server-mode (4) reply to `request`.
function makeReply(request, opts = {}) {
	const {
		unixTime = Date.now() / 1000,
		mode = 4,
		stratum = 2,
		leap = 0,
		refId = null,
		echoOrigin = true,
		zeroTransmit = false
	} = opts;
	const reply = Buffer.alloc(48);
	reply[0] = (leap << 6) | (4 << 3) | mode;
	reply[1] = stratum;
	reply[2] = 6;
	if (refId) reply.write(refId, 12, 'ascii');
	writeTimestamp(reply, 16, unixTime);
	if (echoOrigin) {
		request.copy(reply, 24, 40, 48);
	} else {
		writeTimestamp(reply, 24, 12345);
	}
	writeTimestamp(reply, 32, unixTime);
	if (!zeroTransmit) writeTimestamp(reply, 40, unixTime);
	return reply;
}

// A raw UDP "NTP server" whose behaviour is controlled by onRequest.
function fakeServer(onRequest) {
	return new Promise(resolve => {
		const socket = dgram.createSocket('udp4');
		socket.on('message', (msg, rinfo) => onRequest(socket, msg, rinfo));
		socket.bind(0, '127.0.0.1', () => resolve(socket));
	});
}

function close(socket) {
	return new Promise(resolve => socket.close(resolve));
}

const sockets = [];
afterEach(async () => {
	await Promise.all(sockets.splice(0).map(close));
});

describe('Client reply validation', () => {
	test('ignores a forged reply from another source and accepts the genuine one', async () => {
		const attacker = dgram.createSocket('udp4');
		await new Promise(r => attacker.bind(0, '127.0.0.1', r));
		sockets.push(attacker);

		const server = await fakeServer((socket, msg, rinfo) => {
			// The attacker even knows the origin timestamp (worst case).
			const forged = makeReply(msg, { unixTime: Date.UTC(2030, 0, 1) / 1000 });
			attacker.send(forged, rinfo.port, rinfo.address);
			setTimeout(() => socket.send(makeReply(msg), rinfo.port, rinfo.address), 50);
		});
		sockets.push(server);

		const client = new Client('127.0.0.1', server.address().port, { timeout: 1000 });
		const { time } = await client.syncTime();

		expect(Math.abs(time.getTime() - Date.now())).toBeLessThan(5000);
	});

	test('ignores a reply whose origin timestamp does not match the request', async () => {
		const server = await fakeServer((socket, msg, rinfo) => {
			const bogus = makeReply(msg, {
				unixTime: Date.UTC(2030, 0, 1) / 1000,
				echoOrigin: false
			});
			socket.send(bogus, rinfo.port, rinfo.address);
			setTimeout(() => socket.send(makeReply(msg), rinfo.port, rinfo.address), 50);
		});
		sockets.push(server);

		const client = new Client('127.0.0.1', server.address().port, { timeout: 1000 });
		const { time } = await client.syncTime();

		expect(Math.abs(time.getTime() - Date.now())).toBeLessThan(5000);
	});

	test('times out when only origin-mismatched replies arrive', async () => {
		const server = await fakeServer((socket, msg, rinfo) => {
			socket.send(makeReply(msg, { echoOrigin: false }), rinfo.port, rinfo.address);
		});
		sockets.push(server);

		const client = new Client('127.0.0.1', server.address().port, { timeout: 300 });
		await expect(client.syncTime()).rejects.toThrow(/timed out/);
	});

	test('ignores non-server-mode and zero-transmit replies', async () => {
		const server = await fakeServer((socket, msg, rinfo) => {
			socket.send(makeReply(msg, { mode: 3 }), rinfo.port, rinfo.address);
			socket.send(makeReply(msg, { zeroTransmit: true }), rinfo.port, rinfo.address);
		});
		sockets.push(server);

		const client = new Client('127.0.0.1', server.address().port, { timeout: 300 });
		await expect(client.syncTime()).rejects.toThrow(/timed out/);
	});

	test('rejects a kiss-of-death reply with the kiss code', async () => {
		const server = await fakeServer((socket, msg, rinfo) => {
			const kod = makeReply(msg, { stratum: 0, leap: 3, refId: 'RATE' });
			socket.send(kod, rinfo.port, rinfo.address);
		});
		sockets.push(server);

		const client = new Client('127.0.0.1', server.address().port, { timeout: 1000 });
		await expect(client.syncTime()).rejects.toThrow(
			'NTP server sent kiss-of-death: RATE'
		);
	});

	test('rejects a reply from an unsynchronized server (leap indicator 3)', async () => {
		const server = await fakeServer((socket, msg, rinfo) => {
			socket.send(makeReply(msg, { leap: 3 }), rinfo.port, rinfo.address);
		});
		sockets.push(server);

		const client = new Client('127.0.0.1', server.address().port, { timeout: 1000 });
		await expect(client.syncTime()).rejects.toThrow(/unsynchronized/);
	});
});

describe('Client against the library Server', () => {
	let server;

	afterEach(() => new Promise(resolve => server.socket.close(resolve)));

	function startServer(handler) {
		server = new Server();
		server.handle(handler);
		return new Promise(resolve => {
			server.socket.once('listening', resolve);
			server.listen(0, '127.0.0.1');
		});
	}

	test('concurrent syncTime calls on one Client both resolve', async () => {
		await startServer((message, response) => {
			message.transmitTimestamp = Date.now() / 1000;
			response(message);
		});

		const client = new Client('127.0.0.1', server.address().port, { timeout: 1000 });
		const results = await Promise.all([client.syncTime(), client.syncTime()]);

		expect(results).toHaveLength(2);
		results.forEach(({ t }) => expect(Math.abs(t)).toBeLessThan(0.05));
	});

	test('round trip offset and delay are close to zero', async () => {
		await startServer((message, response) => {
			message.transmitTimestamp = Date.now() / 1000;
			response(message);
		});

		const client = new Client('127.0.0.1', server.address().port, { timeout: 1000 });
		const before = Date.now() / 1000;
		const { t, d, originateTimestamp, receiveTimestamp } = await client.syncTime();

		// Timestamps must keep their fractional part (no whole-second truncation).
		expect(Math.abs(originateTimestamp - NTP_DELTA - before)).toBeLessThan(0.05);
		expect(Math.abs(receiveTimestamp - NTP_DELTA - before)).toBeLessThan(0.05);
		expect(Math.abs(t)).toBeLessThan(0.05);
		expect(d).toBeGreaterThanOrEqual(-0.001);
		expect(d).toBeLessThan(0.05);
	});

	test('server fills in transmitTimestamp when the handler does not', async () => {
		await startServer((message, response) => response(message));

		const client = new Client('127.0.0.1', server.address().port, { timeout: 1000 });
		const { t, d } = await client.syncTime();

		expect(Math.abs(t)).toBeLessThan(0.05);
		expect(d).toBeLessThan(0.05);
	});
});
