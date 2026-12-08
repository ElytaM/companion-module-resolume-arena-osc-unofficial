const osc = require('osc')

function onOscMessage(root, message, machine = 1, info) {
	const args = (message.args || []).map((arg) =>
		arg && typeof arg === 'object' && 'type' in arg ? arg : { type: 's', value: arg })
	if (!root.handleArenaIncoming(message.address, args, machine) && machine === 1) {
		root._queueGenericOscFeedback(message.address, args, info)
	}
}

// Raw TCP can split or combine OSC messages independently of socket data events.
function onDataHandler(root, buffer) {
	const offset = { idx: 0 }
	while (offset.idx < buffer.length) {
		const start = offset.idx
		try {
			const packet = osc.readPacket(buffer, { metadata: true }, offset)
			if (offset.idx <= start || offset.idx > buffer.length) return buffer.subarray(start)
			const dispatch = (message) => {
				if (message.address) onOscMessage(root, message)
				else message.packets?.forEach(dispatch)
			}
			dispatch(packet)
		} catch {
			return buffer.subarray(start)
		}
	}
	return Buffer.alloc(0)
}

module.exports = { onDataHandler, onOscMessage }
