'use strict'

const assert = require('node:assert/strict')
const dgram = require('node:dgram')
const net = require('node:net')
const { once } = require('node:events')
const { setTimeout: delay } = require('node:timers/promises')
const test = require('node:test')
const osc = require('osc')
const Arena = require('../src/index')
const TcpConnection = require('../src/tcp-connection')

function harness(t) {
	const instance = new Arena({ id: 'net-test', _isInstanceContext: true })
	const values = {}
	const statuses = []
	for (const name of ['log', 'checkFeedbacks', 'checkAllFeedbacks', 'setActionDefinitions',
		'setFeedbackDefinitions', 'setPresetDefinitions', 'setVariableDefinitions']) instance[name] = () => {}
	instance.setVariableValues = (patch) => Object.assign(values, patch)
	instance.updateStatus = (status) => statuses.push(status)
	t.after(() => instance.destroy())
	return { instance, values, statuses }
}

async function waitFor(predicate) {
	for (let i = 0; i < 100; i++) {
		if (predicate()) return
		await delay(15)
	}
	assert.ok(predicate(), 'expected network state did not arrive')
}

function udp(t, type = 'udp4', host = '127.0.0.1') {
	const socket = dgram.createSocket(type)
	t.after(() => { try { socket.close() } catch {} })
	const ready = once(socket, 'listening')
	socket.bind(0, host)
	return ready.then(() => socket)
}

const config = (targetPort, over = {}) => ({
	host: '127.0.0.1', protocol: 'udp', listen: false, targetPort, thumbnails_enabled: false, ...over,
})
const packet = (address, value) => Buffer.from(osc.writePacket({
	address, args: [{ type: 'f', value }],
}, { metadata: true }))

test('parallel UDP reconnects use one transport and invalid config stops old timers', async (t) => {
	const { instance } = harness(t)
	const sink = await udp(t)
	await instance.init(config(sink.address().port, { listen: true, feedbackPort: 0 }), true)
	await waitFor(() => instance._udpLinks[1]?.ready)
	const first = instance.udpPort.socket
	const attempts = Array.from({ length: 16 }, () => instance._doReconnect())
	assert.equal(new Set(attempts).size, 1)
	await Promise.all(attempts)
	await waitFor(() => instance._udpLinks[1]?.ready)
	const second = instance.udpPort.socket
	assert.notEqual(second, first)
	assert.throws(() => first.address())
	await instance.configUpdated({ ...instance.config, host: '' })
	assert.equal(instance.oscState, null)
	assert.equal(instance._udpHealthTimer, null)
	assert.equal(instance.udpPort, null)
	assert.throws(() => second.address())
})

test('UDP bind collision retries and a valid reply restores either machine', async (t) => {
	const { instance, values, statuses } = harness(t)
	const sink = await udp(t)
	const other = await udp(t)
	const blocked = await udp(t, 'udp4', '0.0.0.0')
	const blockedPort = blocked.address().port
	await instance.init(config(sink.address().port, {
		listen: true, feedbackPort: blockedPort, machine2_enabled: true, host2: '127.0.0.1',
		targetPort2: other.address().port, feedbackPort2: 0,
	}), true)
	await waitFor(() => values.arena_osc_status_1 === 'bind_error' && instance._udpLinks[2]?.ready)
	assert.equal(statuses.at(-1), 'connection_failure')
	await new Promise((resolve) => blocked.close(resolve))
	instance._checkUdpHealth(true)
	await waitFor(() => instance._udpLinks[1]?.ready)

	const primaryReply = () => sink.send(packet('/composition/speed', 0.25), blockedPort, '127.0.0.1')
	const secondaryReply = () => other.send(packet('/composition/speed', 0.25), instance.udpPort2.socket.address().port, '127.0.0.1')
	primaryReply()
	secondaryReply()
	await waitFor(() => statuses.at(-1) === 'ok')
	instance._checkUdpHealth(true, Date.now() + 15000)
	assert.equal(values.arena_osc_status_1, 'timeout')
	assert.equal(values.arena_osc_status_2, 'timeout')
	primaryReply()
	await waitFor(() => values.arena_osc_status_1 === 'ok')
	assert.equal(statuses.at(-1), 'connection_failure')
	instance.udpPort2.emit('error', Object.assign(new Error('Interface down'), { code: 'ENETDOWN' }))
	assert.equal(values.arena_osc_status_2, 'network_error')
	secondaryReply()
	await waitFor(() => statuses.at(-1) === 'ok')
})

test('UDP sends to an IPv6 loopback receiver', { timeout: 3000 }, async (t) => {
	let sink
	try { sink = await udp(t, 'udp6', '::1') } catch (error) {
		if (['EAFNOSUPPORT', 'EADDRNOTAVAIL', 'EPROTONOSUPPORT'].includes(error.code)) return t.skip('IPv6 loopback unavailable')
		throw error
	}
	const { instance } = harness(t)
	await instance.init(config(sink.address().port, { host: '::1' }), true)
	await waitFor(() => instance._udpLinks[1]?.ready)
	const received = once(sink, 'message')
	await instance._sendOSC('/example', [{ type: 'f', value: 0.25 }])
	const [buffer] = await received
	assert.equal(osc.readPacket(buffer, {}).address, '/example')
})

test('parallel TCP commands share one connection, release it and reconnect after a reset', async (t) => {
	const { instance } = harness(t)
	const sockets = new Set()
	let connections = 0
	const server = net.createServer((socket) => {
		connections++
		sockets.add(socket)
		socket.on('error', () => {})
		socket.on('close', () => sockets.delete(socket))
		socket.resume()
	})
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
	t.after(() => { for (const socket of sockets) socket.destroy(); server.close() })
	const client = new TcpConnection(instance, '127.0.0.1', server.address().port, false)
	t.after(() => client.closeConnection())
	await Promise.all(Array.from({ length: 32 }, () => client.sendCommand('/example', [])))
	assert.equal(connections, 1)
	for (const socket of sockets) socket.resetAndDestroy()
	await waitFor(() => !client.isConnected())
	await client.sendCommand('/example', [])
	assert.equal(connections, 2)
	await client.closeConnection()
	await waitFor(() => sockets.size === 0)
})

test('raw TCP decodes split messages and writes raw OSC without SLIP bytes', async (t) => {
	const { instance } = harness(t)
	let received
	const server = net.createServer((socket) => {
		socket.on('error', () => {})
		socket.once('data', (data) => { received = osc.readPacket(data, {}) })
		const incoming = packet('/example/return', 0.5)
		socket.write(incoming.subarray(0, incoming.length - 2))
		setTimeout(() => socket.write(incoming.subarray(incoming.length - 2)), 30)
	})
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
	t.after(() => server.close())
	const client = new TcpConnection(instance, '127.0.0.1', server.address().port, true, true)
	t.after(() => client.closeConnection())
	await client.sendCommand('/example/send', [{ type: 'f', value: 0.25 }])
	await waitFor(() => received && instance.onDataReceived['/example/return'])
	assert.equal(received.address, '/example/send')
	assert.equal(instance.onDataReceived['/example/return'][0].value, 0.5)
})

test('OSC bursts coalesce broad feedback checks without dropping the latest state', async (t) => {
	const { instance, values } = harness(t)
	let checks = 0
	instance.checkAllFeedbacks = () => checks++
	const { onOscMessage } = require('../src/data-handler')
	for (let i = 0; i < 1000; i++) onOscMessage(instance, { address: '/example', args: [{ type: 'i', value: i }] })
	assert.equal(instance.onDataReceived['/example'][0].value, 999)
	await waitFor(() => checks === 1)
	assert.equal(values.latest_received_raw, '/example 999')
})
