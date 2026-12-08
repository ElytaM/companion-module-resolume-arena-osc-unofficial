// Utility functions

const dns = require('dns')

/**
 * Check if a string is a valid IPv4/IPv6 address
 */
function isValidIPAddress(str) {
	return Boolean(require('node:net').isIP(str))
}

/**
 * Resolve a hostname to IP address
 */
async function resolveHostname(root, hostname) {
	return new Promise((resolve, reject) => {
		let expired = false
		const timer = setTimeout(() => {
			expired = true
			reject(new Error(`DNS lookup timed out for ${hostname}`))
		}, 3000)
		dns.lookup(hostname, (err, address) => {
			clearTimeout(timer)
			if (expired) return
			if (err) {
				reject(new Error(`DNS lookup failed for ${hostname}: ${err.message}`))
			} else {
				root.log('debug', `Resolved ${hostname} to ${address}`)
				resolve(address)
			}
		})
	})
}

/**
 * Parse a space-delimited OSC arguments string into typed argument objects.
 * Handles integers, floats, booleans, quoted strings, and unquoted strings.
 */
function parseArguments(str) {
	if (!str || str.trim() === '') return { args: [], error: null }

	// Normalize curly quotes to straight quotes
	str = str.replaceAll(/[\u201C\u201D\u201E\u201F]/g, '"')

	const regex = /(-?\d+(?:\.\d+)?)|true|false|"((?:[^"\\]|\\.)+)"|'((?:[^'\\]|\\.)+)'|\S+/g
	const args = []
	let match

	while ((match = regex.exec(str)) !== null) {
		if (match[1] !== undefined) {
			if (match[1].includes('.')) {
				args.push({ type: 'f', value: parseFloat(match[1]) })
			} else {
				args.push({ type: 'i', value: parseInt(match[1]) })
			}
		} else if (match[2] !== undefined) {
			args.push({ type: 's', value: match[2].replace(/\\"/g, '"') })
		} else if (match[3] !== undefined) {
			args.push({ type: 's', value: match[3].replace(/\\'/g, "'") })
		} else if (match[0] === 'true') {
			args.push({ type: 'T' })
		} else if (match[0] === 'false') {
			args.push({ type: 'F' })
		} else {
			args.push({ type: 's', value: match[0] })
		}
	}

	return { args, error: null }
}

/**
 * Evaluate a comparison between two values
 */
function evaluateComparison(actual, expected, comparison) {
	switch (comparison) {
		case 'equal':
			return actual == expected
		case 'notequal':
			return actual != expected
		case 'greaterthan':
			return actual > expected
		case 'lessthan':
			return actual < expected
		case 'greaterthanequal':
			return actual >= expected
		case 'lessthanequal':
			return actual <= expected
		default:
			return false
	}
}

/**
 * Set up OSC client/listener based on config protocol
 */

// Extract the OSC address string from a raw UDP packet buffer.
// OSC addresses start at byte 0 with '/', are ASCII, null-terminated.
function _extractOscAddress(buf) {
	try {
		if (!buf || buf.length < 4 || buf[0] !== 0x2F) return null
		const nullIdx = buf.indexOf(0x00)
		if (nullIdx < 1) return null
		return buf.slice(0, nullIdx).toString('ascii')
	} catch { return null }
}

// Returns true if this OSC address should be blocked from the relay.
// Filtered: clip transport/position (very high frequency — can cause backup jitter)
//           clip select/selected events (causes backup to react to UI focus changes)
function _shouldFilterFromRelay(address) {
	if (!address) return false
	if (address.includes('/transport/position')) return true
	if (address.endsWith('/selected')) return true
	if (address.endsWith('/select')) return true
	return false
}

function setupOSC(root, config = root.config) {
	const osc = require('osc')
	const dgram = require('node:dgram')
	const { isIP } = require('node:net')
	const { onOscMessage } = require('./data-handler')

	if (config.protocol !== 'udp') {
		const TcpConnection = require('./tcp-connection')
		root.client = new TcpConnection(root, root.targetHost, Number(config.targetPort), config.listen, config.protocol === 'tcp-raw')
		root.setVariableValues({ arena_osc_status_1: 'disabled', arena_osc_status_2: 'disabled' })
		if (config.listen) void root.client.openConnection().catch(() => {})
		else root.updateStatus('ok', 'TCP connects when the first OSC command is sent')
		return
	}

	const createPort = (machine, host, targetPort, feedbackPort) => {
		const family = isIP(host) === 6 ? 'udp6' : 'udp4'
		const address = family === 'udp6' ? '::' : '0.0.0.0'
		const socket = dgram.createSocket(family)
		const port = new osc.UDPPort({ metadata: true, remoteAddress: host, remotePort: targetPort })
		const peer = (value) => {
			const ip = value.split('%')[0]
			return isIP(ip) === 6 ? new URL(`http://[${ip}]`).hostname : ip
		}
		const expectedPeer = peer(host)
		const knownPeers = new Map()
		port.socket = socket
		const link = { port, host, targetPort, status: 'opening', ready: false, binding: false, lastReply: 0 }
		root._udpLinks[machine] = link
		const current = () => !root._destroyed && root._udpLinks[machine] === link
		link.bind = () => {
			if (!current() || link.ready || link.binding) return
			link.binding = true
			try {
				socket.bind(config.listen ? Number(feedbackPort) || 0 : 0, address)
			} catch (err) {
				port.emit('error', err)
			}
		}

		socket.on('error', (err) => port.emit('error', err))
		port.sendRaw = (encoded, remoteHost = host, remotePort = targetPort) => {
			if (!current() || !link.ready) return
			try {
				socket.send(encoded, remotePort, remoteHost, (err) => {
					if (!current()) return
					if (err) port.emit('error', err)
					else if (!config.listen && link.status === 'network_error') root._setUdpStatus(machine, 'send_only')
				})
			} catch (err) { port.emit('error', err) }
		}
		port.on('error', (err) => {
			if (!current()) return
			if (link.ready && !err.code) {
				root.log('debug', `Arena ${machine} OSC: ${err.message}`)
				return
			}
			link.binding = false
			const status = link.ready ? 'network_error' : 'bind_error'
			if (link.status !== status) root.log('warn', `Arena ${machine} UDP: ${err.message}`)
			root._setUdpStatus(machine, status)
		})
		socket.once('listening', () => {
			if (!current()) return
			link.ready = true
			link.binding = false
			link.startedAt = Date.now()
			port.emit('open', socket)
			root._setUdpStatus(machine, config.listen ? 'waiting' : 'send_only')
			if (config.listen) port.send({ address: '/composition/speed', args: [{ type: 's', value: '?' }] })
			if (machine === 1) setupRelays(socket)
		})
		if (config.listen) port.on('message', (message, _, info) => {
			if (!current()) return
			if (info?.address) {
				if (!knownPeers.has(info.address)) {
					if (knownPeers.size >= 16) knownPeers.clear()
					knownPeers.set(info.address, peer(info.address) === expectedPeer)
				}
				if (knownPeers.get(info.address)) root._noteUdpReply(machine)
			}
			onOscMessage(root, message, machine, info)
		})
		link.bind()
		return port
	}

	const setupRelays = (socket) => {
		const relays = []
		for (let index = 0; index < 5; index++) {
			const key = index === 0 ? 'relay' : `relay${index + 1}`
			const host = config[`${key}_host`]?.trim()
			const port = Number(config[`${key}_port`])
			if (!config[`${key}_enabled`] || !host || !port) continue
			const relay = dgram.createSocket(isIP(host) === 6 ? 'udp6' : 'udp4')
			relay.on('error', (err) => root.log('warn', `OSC Relay ${index + 1}: ${err.message}`))
			root._relaySockets[index] = relay
			relays.push({ relay, port, host, filter: config[`${key}_filter_transport`] !== false })
		}
		if (!relays.length) return
		socket.on('message', (buffer) => {
			if (root.udpPort?.socket !== socket) return
			const filtered = _shouldFilterFromRelay(_extractOscAddress(buffer))
			for (const { relay, port, host, filter } of relays) {
				if (!filter || !filtered) relay.send(buffer, port, host, (err) => {
					if (err) root.log('debug', `OSC Relay: ${err.message}`)
				})
			}
		})
	}

	root.udpPort = createPort(1, root.targetHost, Number(config.targetPort), config.feedbackPort)
	if (config.machine2_enabled && root.targetHost2) {
		root.udpPort2 = createPort(2, root.targetHost2, Number(config.targetPort2 || 7000), config.feedbackPort2)
	}
	root._publishUdpHealth()
	root._startUdpHealth(config.listen)
}

module.exports = { isValidIPAddress, resolveHostname, parseArguments, evaluateComparison, setupOSC }
