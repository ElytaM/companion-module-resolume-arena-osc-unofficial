'use strict'

const { fetchClip } = require('./thumbnail-client')
const MAX_PENDING_OPERATIONS = 128

const TYPES = new Map([
	['ParamRange', 'range'], ['ParamNumber', 'number'], ['ParamBoolean', 'boolean'], ['ParamChoice', 'choice'],
	['ParamEvent', 'event'], ['ParamTrigger', 'event'], ['ParamColor', 'color'],
])
const oscName = (name) => String(name || '').normalize('NFKD').toLowerCase().replace(/[^a-z0-9_]/g, '')

function clipFxEnabled(slot) {
	return slot?.type === 'clip' && (slot.clipFx?.enabled ?? Boolean(slot.clipActions?.length))
}

function clipParameters(clip) {
	const parameters = new Map()
	const addGroup = (path, group, entries, oscPrefix, addresses = {}) => {
		for (const [name, param] of Object.entries(entries || {})) {
			const kind = TYPES.get(param?.valuetype)
			if (!kind || !Number.isSafeInteger(param.id) || param.readonly || param.read_only) continue
			if (kind === 'range' && (!Number.isFinite(param.value) || !(param.max > param.min))) continue
			if (kind === 'number' && !Number.isSafeInteger(param.value)) continue
			if (kind === 'color' && (typeof param.value !== 'string' || !/^#(?:[a-f\d]{3}|[a-f\d]{4}|[a-f\d]{6}|[a-f\d]{8})$/i.test(param.value))) continue
			if (kind === 'choice' && !param.options?.length) continue
			const key = JSON.stringify([...path, name])
			const oscPath = addresses[name] || `${oscPrefix}/${oscName(name)}`
			parameters.set(key, { ...param, key, kind, name, group, oscPath })
		}
	}
	for (const [track, label] of [['video', 'Video'], ['audio', 'Audio']]) {
		const data = clip[track]
		if (!data) continue
		const source = data.description || label
		addGroup([track, 'source', source], source, data.sourceparams, `${track}/source/${oscName(source)}`)
		const counts = new Map()
		for (const effect of data.effects || []) {
			const name = oscName(effect.name)
			counts.set(name, (counts.get(name) || 0) + 1)
		}
		const occurrences = new Map()
		for (const effect of data.effects || []) {
			const name = effect.name
			const oscEffect = oscName(name)
			if (!oscEffect) continue
			const occurrence = (occurrences.get(oscEffect) || 0) + 1
			occurrences.set(oscEffect, occurrence)
			const label = effect.display_name || name
			const group = counts.get(oscEffect) > 1 ? `${label} ${occurrence}` : label
			// Arena numbers repeated effects in chain order: mirror, mirror2, mirror3.
			const prefix = `${track}/effects/${oscEffect}${occurrence > 1 ? occurrence : ''}`
			addGroup([track, 'effect', name, occurrence], group, {
				...(effect.bypassed && { Bypass: effect.bypassed }),
				...effect.mixer, ...effect.params,
			}, oscEffect === 'transform' ? prefix : `${prefix}/effect`, {
				...(effect.bypassed && { Bypass: `${prefix}/bypassed` }),
				...(effect.mixer && { 'Blend Mode': `${prefix}/mixer/blendmode` }),
				...(effect.mixer && effect.params?.Opacity && { Opacity: `${prefix}/opacity` }),
			})
		}
		addGroup([track], label, { Opacity: data.opacity, Volume: data.volume, Pan: data.pan, ...data.mixer }, track, {
			'Blend Mode': `${track}/mixer/blendmode`,
		})
	}
	return parameters
}

function oscArgs(parameter, value) {
	if (parameter.kind === 'range') return [{ type: 's', value: 'a' }, { type: 'f', value }]
	if (parameter.kind === 'color') {
		const rgba = value.slice(1).match(/../g).map((part) => parseInt(part, 16))
		return [{ type: 'r', value: { r: rgba[0], g: rgba[1], b: rgba[2], a: rgba[3] / 255 } }]
	}
	return [{ type: 'i', value: Number(value) }]
}

function rotatedColor(color, delta) {
	if (typeof color !== 'string' || !/^#(?:[a-f\d]{3}|[a-f\d]{4}|[a-f\d]{6}|[a-f\d]{8})$/i.test(color)) return color
	const size = color.length <= 5 ? 1 : 2
	const channels = color.slice(1).match(size === 1 ? /./g : /../g)
	const [r, g, b, a = 255] = channels.map((part) => parseInt(size === 1 ? part.repeat(2) : part, 16))
	const min = Math.min(r, g, b), max = Math.max(r, g, b)
	const chroma = max - min
	let hue = chroma === 0 ? 0 : max === r ? (g - b) / chroma : max === g ? 2 + (b - r) / chroma : 4 + (r - g) / chroma
	hue = ((hue + delta / 60) % 6 + 6) % 6
	const intensity = chroma || max || 255
	const x = intensity * (1 - Math.abs(hue % 2 - 1))
	const rgb = [[intensity, x, 0], [x, intensity, 0], [0, intensity, x], [0, x, intensity], [x, 0, intensity], [intensity, 0, x]][Math.floor(hue)]
	return '#' + [...rgb.map((v) => v + (chroma ? min : 0)), a].map((v) => Math.round(v).toString(16).padStart(2, '0')).join('')
}

function parameterChange(parameter, operation) {
	const { kind, value, min, max, options, index } = parameter
	if (kind === 'event') return operation.press ? { value: true } : null
	if (kind === 'boolean') return operation.press ? { value: !value } : null
	if (kind === 'choice') {
		const step = operation.press ? 1 : operation.ticks
		const current = Number.isInteger(index) ? index : Math.max(0, options.indexOf(value))
		const next = ((current + step) % options.length + options.length) % options.length
		return { value: next }
	}
	if (operation.press) return null
	if (kind === 'color') return { value: rotatedColor(value, operation.ticks * 5) }
	if (kind === 'number') return { value: Math.max(min ?? Number.MIN_SAFE_INTEGER, Math.min(max ?? Number.MAX_SAFE_INTEGER, value + operation.ticks)) }
	const step = (max - min) * operation.step
	return { value: Math.max(min, Math.min(max, value + step)) }
}

function valueLabel(parameter) {
	if (parameter.kind === 'boolean') return parameter.value ? 'ON' : 'OFF'
	if (parameter.kind === 'range') return Number(parameter.value.toFixed(3))
	return parameter.value ?? (parameter.kind === 'event' ? 'TRIGGER' : '—')
}

class ClipActionPanel {
	constructor(instance) {
		this.instance = instance
		this.session = null
		this.gestures = new Map()
	}

	current(session = this.session) {
		return session && this.session === session && this.instance.presetSlots[session.slotId] === session.slot
	}

	close(publish = true) {
		this.gestures.clear()
		if (!this.session) return
		clearTimeout(this.session.timer)
		clearTimeout(this.session.removeTimer)
		clearInterval(this.session.blinkTimer)
		this.session = null
		if (publish) {
			this.instance._syncControlPanelVars()
			this.instance.checkFeedbacks('arena_control_slot', 'preset_slot')
		}
	}

	async read(session) {
		const slot = session.slot
		const { host, port } = this.instance._restConnection(slot.machine || 1)
		if (!host) throw new Error('Arena connection is unavailable')
		const clip = await fetchClip(host, port, slot.layer, slot.clip).catch((err) => {
			if (err.status === 404) session.clipChanged = true
			throw err
		})
		const name = clip.name?.value?.replace(/#/g, String(slot.clip))
		const differentClip = slot.clipId ? slot.clipId !== clip.id :
			name && name !== slot.name && slot.name !== `L${slot.layer}C${slot.clip}`
		if (clip.connected?.value === 'Empty' || !Number.isSafeInteger(clip.id) || differentClip ||
			(session.clipId && clip.id !== session.clipId)) {
			session.clipChanged = true
			throw new Error('The clip at this slot has changed')
		}
		return clip
	}

	async open(slotId, mode) {
		const slot = this.instance.presetSlots[slotId]
		if (slot?.type !== 'clip') return
		this.close(false)
		const session = {
			slot, slotId, mode, page: 0, parameters: new Map(), pending: [], loading: true,
			saved: [...(slot.clipActions || [])], autostart: slot.clipFx?.autostart === true,
		}
		this.session = session
		if (mode === 'live') {
			session.blink = true
			session.blinkTimer = setInterval(() => {
				session.blink = !session.blink
				this.instance.checkFeedbacks('preset_slot')
			}, 600)
			session.blinkTimer.unref?.()
		}
		this.instance._syncControlPanelVars()
		this.instance.checkFeedbacks('arena_control_slot', 'preset_slot')
		await this.load(session)
	}

	async load(session) {
		session.error = null
		session.clipChanged = false
		session.loading = true
		this.instance.checkFeedbacks('arena_control_slot')
		try {
			const clip = await this.read(session)
			if (!this.current(session)) return
			session.clipId = clip.id
			session.parameters = clipParameters(clip)
			session.connected = clip.connected?.value === 'Connected'
		} catch (err) {
			if (this.current(session)) this.error(session, err)
		} finally {
			if (this.current(session)) {
				session.loading = false
				this.instance.checkFeedbacks('arena_control_slot')
			}
		}
	}

	error(session, err) {
		session.error = session.clipChanged ? 'CLIP MOVED' : 'RETRY ARENA'
		this.instance.log('warn', `[clip-actions] Slot ${session.slotId}: ${err.message}`)
	}

	entries(session) {
		const inputs = [session.parameters, session.saved, session.mode, session.loading,
			session.error, session.adjusting, session.connected, clipFxEnabled(session.slot)]
		const cached = session.entriesCache
		if (cached && inputs.every((value, i) => value === cached.inputs[i])) return cached.entries
		const entries = this.buildEntries(session)
		session.entriesCache = { inputs, entries }
		return entries
	}

	buildEntries(session) {
		const saved = session.saved
		const byId = new Map([...session.parameters.values()].map((parameter) => [parameter.id, parameter]))
		const resolved = saved.map((binding) => {
			const parameter = binding.id && binding.clipId === session.clipId
				? byId.get(binding.id)
				: session.parameters.get(binding.key)
			return parameter ? { ...parameter, binding } : { ...binding, binding, missing: true }
		})
		const status = session.loading || session.error
		const info = status ? [{ action: session.error ? 'retry' : 'status', name: session.error || 'LOADING…' }] : []
		if (session.adjusting && !status) return [
			{ action: 'decrease', name: '−', parameter: session.adjusting },
			{ action: 'increase', name: '+', parameter: session.adjusting },
		]
		if (session.mode !== 'configure') return [
			{ action: 'start', name: session.connected ? 'RESTART\nCLIP' : 'START CLIP' },
			...(status ? info : resolved),
		]
		return [
			{ action: 'autostart' },
			{ action: 'add', name: 'ADD\nPARAMETER' },
			clipFxEnabled(session.slot) ? { action: 'disable', name: 'SIMPLE\nMODE' } : { action: 'enable', name: 'ENABLE\nFX MODE' },
			...info, ...(!session.loading ? resolved : []),
		]
	}

	pickerGroups(session) {
		if (session.pickerItems?.source === session.parameters) return session.pickerItems.groups
		const groups = new Map()
		for (const parameter of session.parameters.values()) {
			if (!groups.has(parameter.group)) groups.set(parameter.group, [])
			groups.get(parameter.group).push(parameter)
		}
		session.pickerItems = { source: session.parameters, groups: [...groups.values()] }
		return session.pickerItems.groups
	}

	movePicker(session, direction, axis) {
		const groups = this.pickerGroups(session)
		if (!groups.length) return
		const picker = session.picker
		const wrap = (index, length) => (index + length) % length
		if (axis === 'group') {
			picker.group = wrap(picker.group + direction, groups.length)
			picker.parameter = 0
		} else {
			const size = groups[picker.group].length
			const next = picker.parameter + direction
			if (axis === 'all' && (next < 0 || next >= size)) {
				picker.group = wrap(picker.group + direction, groups.length)
				picker.parameter = direction < 0 ? groups[picker.group].length - 1 : 0
			} else picker.parameter = wrap(next, size)
		}
		this.instance.checkFeedbacks('arena_control_slot')
	}

	pickerLayout(session, count) {
		const groups = this.pickerGroups(session)
		const { group, parameter } = session.picker
		const selected = groups[group]?.[parameter]
		if (!selected) return { entries: [{ action: 'status', name: 'NO\nPARAMETERS' }], last: true }
		const binding = session.saved.find((item) => item.id && item.clipId === session.clipId ? item.id === selected.id : item.key === selected.key)
		const choice = { ...selected, binding, picker: true }
		const last = group === groups.length - 1 && parameter === groups[group].length - 1
		if (count === 2) return { entries: [choice], last }
		return { entries: [
			{ action: 'picker_next', name: `${selected.group}\n${parameter + 1}/${groups[group].length}  NEXT` },
			choice,
			{ action: 'picker_previous', name: '← PREV\nPARAM' },
		].slice(0, count - 1), last }
	}

	layout(count) {
		const session = this.session
		if (session.picker) return { pages: 1, ...this.pickerLayout(session, count) }
		const entries = this.entries(session)
		const pageSize = count - 1
		const pages = Math.max(1, Math.ceil(entries.length / pageSize))
		session.page = Math.min(session.page, pages - 1)
		return { pages, entries: entries.slice(session.page * pageSize, (session.page + 1) * pageSize) }
	}

	gesture(phase, source, position, count) {
		const session = this.session
		if (phase === 'press') return this.press(position, count, false, true)
		if (phase === 'down') {
			if (session.mode !== 'configure') return this.press(position, count)
			const item = this.layout(count).entries[position - 1]
			this.gestures.set(source, { session, page: session.page, item: item?.key ?? item?.group ?? item?.action })
			return
		}
		const pending = this.gestures.get(source)
		this.gestures.delete(source)
		if (!pending || pending.session !== session || pending.page !== session.page) return
		const item = this.layout(count).entries[position - 1]
		if (pending.item !== (item?.key ?? item?.group ?? item?.action)) return
		return this.press(position, count, phase === 'hold')
	}

	async press(position, count, hold = false, legacy = false) {
		const session = this.session
		const { pages, entries, last } = this.layout(count)
		if (position === count) {
			if (session.picker) {
				if (count === 2 && !hold && !last) this.movePicker(session, 1, 'all')
				else {
					session.picker = null
					this.instance.checkFeedbacks('arena_control_slot')
				}
			} else if (!hold && pages > 1) {
				this.page(this.pagesBackwards(session, pages) ? -1 : 1, count)
			} else if (session.adjusting) {
				session.adjusting = null
				session.page = session.returnPage
				session.backwards = session.returnBackwards
				this.instance.checkFeedbacks('arena_control_slot')
			} else this.close()
			return
		}
		const parameter = entries[position - 1]
		if (!parameter) return
		if (parameter.action === 'retry') {
			if (!hold && !session.loading) await this.load(session)
			return
		}
		if (session.mode === 'configure') {
			if (parameter.action === 'autostart' && !hold) {
				session.autostart = !session.autostart
				if (clipFxEnabled(session.slot)) this.saveSettings(session, true)
				this.instance.checkFeedbacks('arena_control_slot', 'preset_slot')
				return
			}
			if (parameter.action === 'disable' && !hold) {
				this.saveSettings(session, false)
				this.close()
				return
			}
			if (parameter.action === 'enable' && !hold) {
				if (session.error) return this.load(session)
				if (session.loading) return
				this.saveSettings(session, true)
				this.instance.checkFeedbacks('arena_control_slot', 'preset_slot')
				return
			}
			if (parameter.action === 'add' && !hold) {
				if (session.error) return this.load(session)
				if (session.loading) return
				session.picker = session.pickerPosition ??= { group: 0, parameter: 0 }
				this.instance.checkFeedbacks('arena_control_slot')
				return
			}
			if ((parameter.action === 'picker_next' || parameter.action === 'picker_previous') && !hold) {
				this.movePicker(session, parameter.action === 'picker_next' ? 1 : -1, 'all')
				return
			}
			if (parameter.action) return
			const { binding, key, name, group, id } = parameter
			const remove = hold || (legacy && binding && session.removeCandidate === binding)
			if (legacy && binding && !remove) {
				clearTimeout(session.removeTimer)
				session.removeCandidate = binding
				session.removeTimer = setTimeout(() => {
					session.removeCandidate = null
					this.instance.checkFeedbacks('arena_control_slot')
				}, 3000)
				session.removeTimer.unref?.()
				this.instance.checkFeedbacks('arena_control_slot')
				return
			}
			if ((remove && !binding) || (!remove && (binding || parameter.missing))) return
			session.removeCandidate = null
			clearTimeout(session.removeTimer)
			session.saved = remove ? session.saved.filter((item) => item !== binding)
				: [...session.saved, { key, name, group, id, clipId: session.clipId }]
			if (clipFxEnabled(session.slot)) this.saveSettings(session, true)
		} else if (parameter.action === 'start') {
			if (!session.clipChanged) {
				session.manualStart = true
				await this.instance._startClipFxSlot(session.slotId)
			}
		} else if (parameter.action === 'increase' || parameter.action === 'decrease') {
			const ticks = parameter.action === 'increase' ? 1 : -1
			this.queue(session, parameter.parameter.id, { step: ticks * 0.02, ticks })
		} else if (!parameter.action && !parameter.missing) {
			if (parameter.kind === 'boolean' || parameter.kind === 'choice' || parameter.kind === 'event') {
				this.queue(session, parameter.id, { press: true })
			} else {
				session.adjusting = parameter
				session.returnPage = session.page
			session.returnBackwards = session.backwards
				session.page = 0
			session.backwards = false
			}
		}
		this.instance.checkFeedbacks('arena_control_slot', 'preset_slot')
	}

	saveSettings(session, enabled) {
		session.slot.clipFx = { enabled, autostart: session.autostart }
		if (session.saved.length) session.slot.clipActions = session.saved
		else delete session.slot.clipActions
		this.instance._savePresetSlots()
	}

	page(direction, count) {
		const { pages } = this.layout(count)
		const session = this.session
		session.page = (session.page + pages + direction) % pages
		session.backwards = direction < 0
		this.instance.checkFeedbacks('arena_control_slot')
	}

	pagesBackwards(session, pages) {
		return session.page > 0 && (session.backwards || session.page === pages - 1)
	}

	rotate(position, count, direction, minStep, maxStep) {
		const session = this.session
		if (session.picker) {
			if (position === 1) this.movePicker(session, direction, count === 2 ? 'all' : 'group')
			if (position === 2) this.movePicker(session, direction, count === 2 ? 'group' : 'parameter')
			return
		}
		if (position === 1) {
			this.page(direction, count)
			return
		}
		if (session.mode === 'configure' || session.loading || session.error) return
		const { entries } = this.layout(count)
		const parameter = session.adjusting || entries[position - 1]
		if (parameter?.missing || !parameter?.kind || parameter.kind === 'event' || parameter.kind === 'boolean') return
		const step = this.instance._calcVelocityStep(`clip-action:${session.clipId}:${parameter.id}`, minStep, maxStep)
		this.queue(session, parameter.id, { step: direction * step, ticks: direction })
	}

	queue(session, id, operation) {
		if (!operation.press) {
			// Different rotary controls commute until a button event needs ordering.
			for (let i = session.pending.length - 1; i >= 0; i--) {
				const queued = session.pending[i]
				if (queued.press) break
				if (queued.id !== id) continue
				queued.step += operation.step
				queued.ticks += operation.ticks
				return
			}
		}
		if (session.pending.length >= MAX_PENDING_OPERATIONS) {
			if (!session.queueWarning) this.instance.log('warn', '[clip-fx] OSC operation queue is full')
			session.queueWarning = true
			return
		}
		session.pending.push({ id, ...operation })
		if (session.timer || session.sending) return
		session.timer = setTimeout(() => {
			session.timer = null
			void this.send(session)
		}, 55)
	}

	async send(session) {
		session.sending = true
		try {
			while (this.current(session) && session.pending.length) {
				const clip = await this.read(session)
				if (!this.current(session)) return
				const parameters = clipParameters(clip)
				const byId = new Map([...parameters.values()].map((parameter) => [parameter.id, parameter]))
				const operations = session.pending.splice(0)
				session.queueWarning = false
				for (const operation of operations) {
					if (!this.current(session)) return
					const parameter = byId.get(operation.id)
					if (!parameter) continue
					const change = parameterChange(parameter, operation)
					if (!change) continue
					const { layer, clip: column, machine } = session.slot
					const address = `/composition/layers/${layer}/clips/${column}/${parameter.oscPath}`
					await this.instance._sendOSC(address, oscArgs(parameter, change.value), machine || 1)
					if (!this.current(session)) return
					if (parameter.kind === 'choice') {
						parameter.index = change.value
						parameter.value = parameter.options[change.value]
					} else if (parameter.kind !== 'event') parameter.value = change.value
				}
				session.parameters = parameters
				this.instance.checkFeedbacks('arena_control_slot')
			}
		} catch (err) {
			session.pending.length = 0
			if (this.current(session)) {
				this.error(session, err)
				this.instance.checkFeedbacks('arena_control_slot')
			}
		} finally {
			session.sending = false
		}
	}

	display(position, count) {
		const session = this.session
		const { pages, entries, last } = this.layout(count)
		const rgb = this.instance._rgb.bind(this.instance)
		const color = rgb(255, 255, 255)
		if (position === count) {
			let text = session.adjusting || session.picker ? '← BACK' : '← EXIT'
			if (session.picker && count === 2 && !last) text = 'NEXT\nPARAM'
			if (pages > 1) text = `${session.page + 1}/${pages}\n${this.pagesBackwards(session, pages) ? '← BACK' : 'NEXT →'}`
			return { text, bgcolor: rgb(60, 0, 70), color }
		}
		const param = entries[position - 1]
		if (!param) return { text: '', bgcolor: rgb(25, 25, 25), color }
		if (param.action === 'autostart') {
			const enabled = session.autostart
			return { text: `AUTOSTART\n${enabled ? 'ON' : 'OFF'}`, bgcolor: enabled ? rgb(0, 120, 55) : rgb(122, 42, 34), color }
		}
		if (param.action === 'increase' || param.action === 'decrease') {
			const current = [...session.parameters.values()].find((item) => item.id === param.parameter.id)
			const label = current?.kind === 'range' ? Number(current.value.toFixed(3)) : current?.value
			return { text: `${param.name} ${param.parameter.name}\n${label ?? '—'}`, bgcolor: rgb(0, 85, 100), color }
		}
		if (param.action) {
			if (param.action === 'enable' && (session.loading || session.error)) {
				return { text: session.error ? 'RETRY ARENA' : 'WAIT FOR\nARENA', bgcolor: rgb(65, 50, 45), color }
			}
			const bgcolor = param.action === 'start' && !session.clipChanged ? rgb(0, 106, 52) : rgb(50, 45, 60)
			return { text: param.name, bgcolor, color }
		}
		if (session.mode === 'configure') {
			if (param.binding && param.binding === session.removeCandidate) {
				return { text: 'REMOVE?', bgcolor: rgb(165, 55, 24), color }
			}
			if (param.picker) {
				const state = param.binding ? '✓ ADDED' : 'ADD'
				const name = count === 2 ? `${param.group}\n${param.name}` : param.name
				return { text: `${name}\n${valueLabel(param)} · ${state}`, bgcolor: param.binding ? rgb(0, 105, 50) : rgb(0, 60, 110), color }
			}
			const label = param.missing ? 'MISSING' : param.binding ? 'HOLD TO REMOVE' : 'PRESS TO ADD'
			return { text: `${param.binding ? '✓ ' : ''}${param.name}\n${label}`, bgcolor: param.binding ? rgb(0, 105, 50) : rgb(0, 60, 110), color }
		}
		return {
			text: `${param.name}\n${param.missing ? 'MISSING' : valueLabel(param)}`,
			bgcolor: rgb(0, 65, 75), color,
		}
	}
}

module.exports = { ClipActionPanel, clipFxEnabled }
