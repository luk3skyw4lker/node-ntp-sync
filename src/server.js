const udp = require('dgram');
const EventEmitter = require('events');
const { NTPPacket, MODES } = require('./packet');

// Raw 8 bytes of the client's transmit timestamp, echoed verbatim as the
// reply's originate timestamp (RFC 5905 origin check needs an exact match).
const kOriginate = Symbol('originate');

function defaultOnInvalidPacket(message, error) {
	console.error('[node-ntp-sync] Invalid packet received', message, error.message)
}

class Server extends EventEmitter {
	constructor(options) {
		super();

		options = options || {}

		this.socket = udp.createSocket('udp4');
		this.socket.on('message', this.parse.bind(this));

		if (options.onInvalidPacket && typeof options.onInvalidPacket == 'function') {
			this._onInvalidPacket = options.onInvalidPacket
		} else {
			this._onInvalidPacket = defaultOnInvalidPacket
		}

		return this;
	}

	handle(handler) {
		this.on('request', handler);
	}

	send(rinfo, message, callback) {
		if (message instanceof NTPPacket) {
			// Stamp the transmit time as late as possible if the handler didn't.
			if (!message.transmitTimestamp) {
				message.transmitTimestamp = Date.now() / 1000;
			}

			const sendPackage = new NTPPacket(MODES.SERVER).bufferize(message);

			const origin = message[kOriginate];
			if (origin && message.originateTimestamp === origin.value) {
				origin.raw.copy(sendPackage, 24);
			}

			this.socket.send(sendPackage, rinfo.port, rinfo.address, callback);

			return this;
		} else {
			throw new Error('Invalid response packet');
		}
	}

	listen(port, address) {
		this.socket.bind(port || 4567, address);

		return this;
	}

	address() {
		return this.socket.address();
	}

	parse(message, rinfo) {
		try {
			const receiveTimestamp = Date.now() / 1000;
			const packet = NTPPacket.parse(message);

			// Units: values parsed from the wire are NTP-era seconds (since 1900).
			// When sent back through bufferize() in server mode, reference, receive
			// and transmit timestamps are expected in Unix seconds (NTP_DELTA is
			// added), while originate is expected in NTP-era seconds (copied as is).
			packet.originateTimestamp = packet.transmitTimestamp;
			Object.defineProperty(packet, kOriginate, {
				value: { value: packet.originateTimestamp, raw: message.slice(40, 48) }
			});
			packet.referenceTimestamp = receiveTimestamp - 5;
			packet.receiveTimestamp = receiveTimestamp;
			// Unset: filled in with the current time by send() unless the handler sets it.
			packet.transmitTimestamp = 0;
			// Keep the defaults previously applied by NTPPacket.parse so replies
			// are not mistaken for Kiss-o'-Death (stratum 0) packets.
			packet.stratum = packet.stratum || 2;
			packet.pollInterval = packet.pollInterval || 10;

			this.emit('request', packet, this.send.bind(this, rinfo));
		} catch (error) {
			this._onInvalidPacket(message, error)
		}

		return;
	}
}

module.exports = Server;
