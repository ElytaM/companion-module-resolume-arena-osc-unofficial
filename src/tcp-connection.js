const osc = require('osc')
const { onDataHandler, onOscMessage } = require('./data-handler')

const CONNECT_TIMEOUT = 5000
const MAX_PENDING_BYTES = 1024 * 1024

class TcpConnection {
	constructor(root, host, port, listen, raw = false) {
		this.root = root
		this.host = host
		this.port = port
		this.listen = listen
		this.raw = raw
		this.tcpPort = null
		this.attempt = null
		this.closed = false
		this.connected = false
	}

	openConnection() {
		if (this.closed) return Promise.reject(new Error('OSC connection has been closed'))
		if (this.connected) return Promise.resolve()
		if (this.attempt) return this.attempt.promise

		const port = new osc.TCPSocketPort({ address: this.host, port: this.port, metadata: true, useSLIP: !this.raw })
		if (this.raw) {
			port.removeAllListeners('data')
			port.encodeOSC = (packet) => osc.writePacket(packet, port.options)
		}
		const attempt = {}
		attempt.promise = new Promise((resolve, reject) => {
			attempt.resolve = resolve
			attempt.reject = reject
		})
		this.tcpPort = port
		this.attempt = attempt
		this.root.updateStatus('connecting')
		attempt.timer = setTimeout(() => this._fail(port, new Error('OSC TCP connection timed out')), CONNECT_TIMEOUT)
		port.on('error', (err) => this._fail(port, err))
		port.on('close', () => this._fail(port, new Error('OSC TCP connection ended')))
		port.on('ready', () => {
			if (this.tcpPort !== port) return
			this.connected = true
			this._settleAttempt()
			this.root.updateStatus('ok')
		})
		if (this.listen) {
			if (this.raw) {
				let pending = Buffer.alloc(0)
				port.on('data', (data) => {
					if (this.tcpPort !== port) return
					if (pending.length + data.length > MAX_PENDING_BYTES) {
						this._fail(port, new Error('Incomplete OSC packet exceeds the TCP buffer limit'))
						return
					}
					pending = onDataHandler(this.root, pending.length ? Buffer.concat([pending, data]) : data)
				})
			} else {
				port.on('message', (message) => {
					if (this.tcpPort === port) onOscMessage(this.root, message)
				})
			}
		}
		try { port.open() } catch (err) { this._fail(port, err) }
		return attempt.promise
	}

	_settleAttempt(error) {
		const attempt = this.attempt
		if (!attempt) return
		this.attempt = null
		clearTimeout(attempt.timer)
		if (error) attempt.reject(error)
		else attempt.resolve()
	}

	_fail(port, error) {
		if (this.tcpPort !== port) return
		this.tcpPort = null
		this.connected = false
		this._settleAttempt(error)
		port.socket?.destroy()
		this.root.updateStatus('connection_failure', error.message)
		this.root.log('warn', `OSC TCP ${this.host}:${this.port}: ${error.message}`)
	}

	async closeConnection() {
		this.closed = true
		const port = this.tcpPort
		this.tcpPort = null
		this.connected = false
		this._settleAttempt(new Error('OSC TCP connection closed'))
		if (!port?.socket || port.socket.closed) return
		await new Promise((resolve) => {
			port.socket.once('close', resolve)
			port.socket.destroy()
		})
	}

	async sendCommand(path, args) {
		if (!this.connected) await this.openConnection()
		const port = this.tcpPort
		if (!this.connected || !port?.socket || port.socket.destroyed) throw new Error('OSC TCP connection closed before sending')
		if (port.socket.writableLength >= MAX_PENDING_BYTES) throw new Error('OSC TCP send buffer is full')
		port.send({ address: path, args })
		if (this.tcpPort !== port) throw new Error('OSC TCP send failed')
	}

	isConnected() {
		return this.connected
	}
}

module.exports = TcpConnection
