const udp = require('dgram');

const { NTPPacket, MODES } = require('./packet');

const NTP_DELTA = 2208988800;

function createPacket() {
	const packet = new NTPPacket(MODES.CLIENT);

	packet.transmitTimestamp = Date.now() / 1000;

	return packet.bufferize(packet);
}

function parse(buffer) {
	const message = NTPPacket.parse(buffer);

	message.destinationTimestamp = Date.now() / 1000 + NTP_DELTA;
	message.time = new Date((message.receiveTimestamp - NTP_DELTA) * 1000);

	// Timestamp Name          ID   When Generated
	// ------------------------------------------------------------
	// Originate Timestamp     T1   time request sent by client
	// Receive Timestamp       T2   time request received by server
	// Transmit Timestamp      T3   time reply sent by server
	// Destination Timestamp   T4   time reply received by client
	const T1 = message.originateTimestamp;
	const T2 = message.receiveTimestamp;
	const T3 = message.transmitTimestamp;
	const T4 = message.destinationTimestamp;

	// The roundtrip delay d and system clock offset t are defined as:
	// -
	// d = (T4 - T1) - (T3 - T2)     t = ((T2 - T1) + (T3 - T4)) / 2
	message.d = T4 - T1 - (T3 - T2);
	message.t = (T2 - T1 + (T3 - T4)) / 2;

	return message;
}

function isZero(buffer, offset) {
	for (let i = offset; i < offset + 8; i++) {
		if (buffer[i] !== 0) return false;
	}
	return true;
}

function isFromServer(socket, rinfo) {
	try {
		const remote = socket.remoteAddress();
		return rinfo.address === remote.address && rinfo.port === remote.port;
	} catch (error) {
		return false;
	}
}

// RFC 5905: a reply must be in server mode and its originate timestamp must
// be exactly the transmit timestamp we sent.
function isReplyTo(data, request) {
	if (!Buffer.isBuffer(data) || data.length < 48) return false;
	if ((data[0] & 0x7) !== MODES.SERVER) return false;
	return data.subarray(24, 32).equals(request.subarray(40, 48));
}

class Client {
	constructor(
		server = 'pool.ntp.org',
		port = 123,
		options = { timeout: 3000 }
	) {
		this.server = server;
		this.port = port;
		this.socket = udp.createSocket('udp4');
		this.options = options;

		return this;
	}

	async syncTime() {
		return new Promise((resolve, reject) => {
			const {
				server,
				port,
				options: { timeout }
			} = this;

			// Every call uses its own socket so concurrent calls can't close each
			// other's socket. `this.socket` is kept only as a backward compatible
			// alias of the socket used by the most recent call.
			const socket = udp.createSocket('udp4');
			this.socket = socket;

			const packet = createPacket();
			let timer;
			let done = false;

			// Settles the promise, clears the timer and closes the socket exactly once.
			const finish = (error, result) => {
				if (done) return;
				done = true;
				clearTimeout(timer);
				socket.close();
				return error ? reject(error) : resolve(result);
			};

			timer = setTimeout(() => {
				finish(new Error("NTP request timed out, server didn't answer"));
			}, timeout);

			socket.on('error', finish);

			socket.on('message', (data, rinfo) => {
				// Bogus or unsolicited packets are ignored: keep waiting for the
				// genuine reply until the timeout fires.
				if (!isFromServer(socket, rinfo) || !isReplyTo(data, packet)) return;

				let message;
				try {
					message = NTPPacket.parse(data);
				} catch (error) {
					return;
				}

				if (message.stratum === 0) {
					const code = message.referenceIdentifier
						.toString('ascii')
						.replace(/\0+$/, '');
					return finish(new Error(`NTP server sent kiss-of-death: ${code}`));
				}

				if (isZero(data, 40)) return;

				if (message.leapIndicator === 3) {
					return finish(
						new Error('NTP server is unsynchronized (leap indicator 3)')
					);
				}

				try {
					return finish(null, parse(data));
				} catch (error) {
					return finish(error);
				}
			});

			try {
				// connect() resolves the hostname and makes the OS drop datagrams
				// coming from any other address/port.
				socket.connect(port, server, err => {
					if (err) return finish(err);

					socket.send(packet, err => {
						if (err) finish(err);
					});
				});
			} catch (error) {
				finish(error);
			}
		});
	}
}

module.exports = Client;
