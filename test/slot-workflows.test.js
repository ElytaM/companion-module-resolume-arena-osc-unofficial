'use strict'

const assert = require('node:assert/strict')
const http = require('node:http')
const test = require('node:test')
const { PNG } = require('pngjs')
const ArenaOscInstance = require('../src/index')

function harness(t, config = {}) {
	const instance = new ArenaOscInstance({ id: 'test', _isInstanceContext: true })
	let actions, feedbacks
	instance.config = config
	instance.log = () => {}
	instance.saveConfig = () => {}
	instance.setVariableValues = () => {}
	instance.checkFeedbacks = () => {}
	instance.setActionDefinitions = (definitions) => { actions = definitions }
	instance.setFeedbackDefinitions = (definitions) => { feedbacks = definitions }
	instance.updateActions()
	instance.updateFeedbacks()
	t.after(() => instance.destroy())
	return {
		instance,
		act: (id, slot, options) => actions[id].callback({ options: { slot, ...options } }),
		display: (id, slot) => feedbacks[id].callback({ options: { slot }, image: { width: 72, height: 72 } }),
	}
}

async function serve(t, instance, handle) {
	const server = http.createServer(handle)
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
	t.after(() => server.close())
	instance.targetHost = '127.0.0.1'
	instance.config.restPort = server.address().port
}

test('auto verify leaves healthy and empty slots usable with a missing clip', async (t) => {
	const { instance, act, display } = harness(t, { thumbnails_enabled: false })
	instance.presetSlots = {
		1: { type: 'clip', layer: 1, clip: 1, name: 'Missing' },
		2: { type: 'clip', layer: 1, clip: 2, name: 'Standby' },
		3: { type: 'clip', layer: 1, clip: 3, name: 'No reply' },
	}
	instance._getClipName = async (_, clip) => ['', 'Standby', null, 'New Clip', 'Another Clip'][clip - 1]
	const sent = []
	const variables = {}
	instance._sendOSC = async (address) => sent.push(address)
	instance.setVariableValues = (values) => Object.assign(variables, values)
	await instance._runAutoVerify()
	assert.equal(instance._verifyMode, false)
	assert.deepEqual(Object.keys(instance._autoVerifyResults), ['1'])
	assert.equal((await display('preset_slot', 1)).bgcolor, instance._rgb(210, 0, 0))
	await act('preset_slot_trigger', 2)
	await act('preset_slot_trigger', 4)
	assert.equal((await display('preset_slot', 4)).text, 'PRESS\nAGAIN')
	instance.handleArenaIncoming('/composition/layers/1/clips/4/selected', [{ value: 1 }], 1)
	await act('preset_slot_trigger', 4)
	assert.equal(instance.presetSlots[4].name, 'New Clip')
	await act('preset_slot_trigger', 1)
	assert.equal(instance._remapSlot, 1)
	assert.equal(variables.arena_control_panel_active, '0')
	assert.equal(display('arena_control_slot', 1).text, 'PICK IN\nARENA')
	await act('preset_slot_trigger', 2)
	await act('preset_slot_trigger', 5)
	instance.handleArenaIncoming('/composition/layers/1/clips/5/selected', [{ value: 1 }], 1)
	await act('preset_slot_trigger', 5)
	assert.equal(instance.presetSlots[5].name, 'Another Clip')
	assert.equal(instance._remapSlot, 1)
	assert.deepEqual(sent, ['/composition/layers/1/clips/2/connect', '/composition/layers/1/clips/2/connect'])
})

test('manual verify leaves renamed clips and missing replies usable while a different clip blinks', async (t) => {
	const { instance, act, display } = harness(t, { thumbnails_enabled: false })
	instance.presetSlots = {
		1: { type: 'clip', layer: 1, clip: 1, name: 'Missing', clipId: 51 },
		2: { type: 'clip', layer: 1, clip: 2, name: 'Old name', clipId: 52 },
		3: { type: 'clip', layer: 1, clip: 3, name: 'No reply', clipId: 53 },
	}
	const replies = {
		1: { id: 61, name: { value: 'Missing' }, connected: { value: 'Disconnected' } },
		2: { id: 52, name: { value: 'Renamed' }, connected: { value: 'Disconnected' } },
		4: { id: 54, name: { value: 'New Clip' }, connected: { value: 'Disconnected' } },
	}
	await serve(t, instance, (req, res) => {
		const clip = replies[req.url.split('/').at(-1)]
		if (clip) res.end(JSON.stringify(clip))
		else res.writeHead(503).end()
	})
	instance._getClipName = async () => null
	const sent = []
	instance._sendOSC = async (address) => sent.push(address)
	instance._verifyMode = true
	await instance._runVerify()
	assert.equal(instance._slotVerification(1).status, 'broken')
	assert.equal(instance._slotVerification(2).status, 'ok')
	assert.equal(instance._slotVerification(3), undefined)
	await act('preset_slot_trigger', 2)
	await act('preset_slot_trigger', 3)
	await act('preset_slot_trigger', 4)
	assert.equal((await display('preset_slot', 4)).text, 'PRESS\nAGAIN')
	instance.handleArenaIncoming('/composition/layers/1/clips/4/selected', [{ value: 1 }], 1)
	await act('preset_slot_trigger', 4)
	assert.equal(instance.presetSlots[4].clipId, 54)
	assert.deepEqual(sent, ['/composition/layers/1/clips/2/connect', '/composition/layers/1/clips/3/connect'])
})

test('upgrading old panel buttons supplies the missing press phase', () => {
	const slot = { value: 1, isExpression: false }
	const legacy = { id: 'legacy', actionId: 'arena_control_slot_press', options: { slot } }
	const modern = { id: 'modern', actionId: 'arena_control_slot_press', options: { slot, phase: { value: 'down', isExpression: false } } }
	const other = { id: 'other', actionId: 'preset_slot_trigger', options: { slot } }
	const [upgrade] = ArenaOscInstance.UpgradeScripts
	assert.deepEqual(upgrade({}, { actions: [legacy, modern, other] }).updatedActions, [
		{ ...legacy, options: { slot, phase: { value: 'press', isExpression: false } } },
	])
})

test('repair waits for a new selection and previews the target before replacing a slot', async (t) => {
	const { instance, act, display } = harness(t, { thumbnails_enabled: false })
	instance.presetSlots[1] = { type: 'clip', layer: 1, clip: 1, name: 'Missing' }
	instance._autoVerifyResults = { 1: { status: 'broken', expected: 'Missing', slot: instance.presetSlots[1] } }
	instance._getClipName = async (_, clip) => clip === 7 ? 'Correct' : 'Old selection'
	instance.handleArenaIncoming('/composition/layers/3/clips/6/selected', [{ value: 1 }], 1)
	await act('preset_slot_trigger', 1)
	assert.equal(display('arena_control_slot', 1).text, 'PICK IN\nARENA')
	await act('arena_control_slot_press', 1)
	assert.equal(instance.presetSlots[1].clip, 1)
	instance.handleArenaIncoming('/composition/layers/3/clips/7/selected', [{ value: 1 }], 1)
	assert.equal(display('arena_control_slot', 1).text, 'ASSIGN\nL3 C7')
	await act('arena_control_slot_press', 1)
	assert.equal(instance.presetSlots[1].clip, 7)
	assert.equal(instance.presetSlots[1].name, 'Correct')
})

test('level page binds its three encoders and opening it sends no default values', async (t) => {
	const { instance, act, display } = harness(t, { control_slot_count: 5 })
	const changes = []
	instance._smoothFadeTo = (path, value) => changes.push([path, value])
	instance._nudgeMasterOpacity = (direction) => changes.push(['master', direction])
	instance._nudgeAudioVolume = (direction) => changes.push(['volume', direction])
	instance._nudgeSpeed = (direction) => changes.push(['speed', direction])
	const rotate = (position, direction = 'right') => act('arena_control_slot_rotate', position, { direction })
	await act('arena_control_panel_activate', 1)
	await rotate(2)
	assert.equal(instance._controlPanelPage, 0)
	await rotate(1)
	assert.match(display('arena_control_slot', 2).text, /^MASTER/)
	assert.match(display('arena_control_slot', 3).text, /^VOL/)
	assert.match(display('arena_control_slot', 4).text, /^SPEED/)
	assert.match(display('arena_control_slot', 5).text, /NEXT/)
	assert.match(display('arena_control_slot', 1).text, /POLL/)
	assert.deepEqual(changes, [])
	await rotate(2)
	await rotate(3, 'left')
	await rotate(4)
	await act('arena_control_slot_press', 4, { phase: 'down' })
	assert.deepEqual(changes, [['master', 'up'], ['volume', 'down'], ['speed', 'up'], ['/composition/speed', 0.25]])
	await rotate(1, 'left')
	assert.equal(instance._controlPanelPage, 0)
})

test('four-key tools keep NEXT last from every levels page', async (t) => {
	const { act, display } = harness(t, { control_slot_count: 4 })
	const next = () => act('arena_control_slot_press', 4)
	await act('arena_control_panel_activate', 1)
	await next()
	assert.match(display('arena_control_slot', 2).text, /^MASTER/)
	assert.match(display('arena_control_slot', 3).text, /^VOL/)
	assert.match(display('arena_control_slot', 4).text, /NEXT/)
	await next()
	assert.match(display('arena_control_slot', 2).text, /^SPEED/)
	assert.match(display('arena_control_slot', 4).text, /NEXT/)
	await act('arena_control_slot_rotate', 1, { direction: 'left' })
	assert.match(display('arena_control_slot', 2).text, /^MASTER/)
})

test('tap tempo uses the native Arena OSC address', async (t) => {
	const { instance, act } = harness(t)
	const sent = []
	instance._sendOSC = async (...args) => sent.push(args)
	await act('arena_bpm_tap')
	assert.deepEqual(sent, [['/composition/tempocontroller/tempotap', []]])
})

test('loop hold tracks the requested clip and decodes the normalized loop count', async (t) => {
	const { instance, act } = harness(t)
	t.mock.timers.enable({ apis: ['setInterval'] })
	let column = 2
	instance.oscState = {
		getActiveClipColumn: () => column,
		getLayerRemainingSeconds: () => 0.5,
		destroy: () => {},
	}
	instance._queryFloat = async () => 3 / 9999
	const sent = []
	instance._sendOSC = async (...args) => sent.push(args)
	await act('arena_loop_start', 1, { watch_layer: 1, watch_clip: 3 })
	t.mock.timers.tick(100)
	assert.deepEqual(sent, [])
	column = 3
	t.mock.timers.tick(100)
	assert.deepEqual(sent, [['/composition/layers/1/clips/3/autopilot/loops', [{ type: 'i', value: 5 }]]])
	await act('arena_loop_fin', 1, { watch_layer: 1, watch_clip: 3 })
})

test('assigning a column animates its key until the REST label is resolved', async (t) => {
	const { instance, display } = harness(t)
	let respond
	const request = new Promise((resolve) => { respond = resolve })
	const requests = []
	await serve(t, instance, async (req, res) => {
		await request
		requests.push(req.url)
		if (req.url.endsWith('/columns/1')) return res.end(JSON.stringify({ name: { value: 'Column #' } }))
		const match = req.url.match(/layers\/(\d+)\/clips\/1$/)
		const layer = Number(match?.[1])
		if (!layer || layer > 19) return res.writeHead(404).end()
		const value = layer === 19 ? 10 : 1
		res.end(JSON.stringify({ name: { value: layer === 19 ? 'Longest clip' : 'Short' }, transport: { controls: { duration: { value } } } }))
	})
	instance._machineSelections[1] = { type: 'column', column: { column: 1 } }
	const assigning = instance._assignSlot(7)
	try {
		const first = await display('preset_slot', 7)
		instance._assignmentFrame++
		const second = await display('preset_slot', 7)
		assert.ok(first.imageBuffer)
		assert.notEqual(first.imageBuffer, second.imageBuffer)
		assert.equal(instance.presetSlots[7], undefined)
	} finally {
		respond()
		await assigning
	}
	assert.equal(instance.presetSlots[7].name, 'C1\n(Longest clip)')
	assert.equal(instance._assignmentTimer, null)
	assert.ok(requests.every((url) => url.endsWith('/1')))
})

test('assignment resolves newer Arena focus by clip ID even on a large grid', async (t) => {
	const { instance } = harness(t)
	const expected = { id: 988, name: { value: 'New focus' }, connected: { value: 'Disconnected' } }
	const requests = []
	await serve(t, instance, (req, res) => {
		requests.push(req.url)
		if (req.url.endsWith('/clips/selected')) return res.end(JSON.stringify(expected))
		if (req.url.endsWith('/layers/selected')) {
			return res.end(JSON.stringify({ clips: [...Array(87).fill(null), { id: expected.id }] }))
		}
		if (req.url.endsWith('/layers/1/clips/1')) return res.end(JSON.stringify({ id: 100, name: { value: 'Old focus' } }))
		const layer = Number(req.url.match(/layers\/(\d+)\/clips\/88$/)?.[1])
		if (!layer || layer > 20) return res.writeHead(404).end()
		return res.end(JSON.stringify(layer === 19 ? expected : { id: layer, name: { value: 'Another clip' } }))
	})
	instance.handleArenaIncoming('/composition/layers/1/clips/1/selected', [{ value: 1 }], 1)
	instance._machineSelections[1].at = Date.now() - 1500
	assert.deepEqual(await instance._readArenaSelection(1), {
		type: 'clip', layer: 19, clip: 88, name: 'New focus', machine: 1, clipId: 988,
	})
	assert.ok(!requests.includes('/api/v1/composition'))
})

test('background thumbnail refresh waits for Arena and follows revisions through GET', async (t) => {
	const { instance } = harness(t)
	const image = (red) => {
		const png = new PNG({ width: 1, height: 1 })
		png.data.set([red, 0, 0, 255])
		return PNG.sync.write(png)
	}
	let revision = 0
	let downloads = 0
	await serve(t, instance, (req, res) => {
		assert.equal(req.method, 'GET')
		if (req.url.endsWith('/thumbnail')) {
			downloads++
			return res.end(image(revision * 70))
		}
		res.end(JSON.stringify({ id: 42, name: { value: 'Source' }, thumbnail: { last_update: String(revision), is_default: false } }))
	})
	const slot = instance.presetSlots[25] = { type: 'clip', layer: 1, clip: 25, name: 'Source' }
	const key = instance._thumbnailKey(slot)
	assert.equal(await instance._loadSlotThumbnail(25, null, false, false, true), false)
	assert.equal(downloads, 0)
	revision = 1
	assert.equal(await instance._loadSlotThumbnail(25, null, false, false, true), true)
	assert.equal(await instance._loadSlotThumbnail(25, null, false, false, true), true)
	assert.equal(downloads, 1)
	revision = 2
	assert.equal(await instance._loadSlotThumbnail(25, null, false, false, true), true)
	assert.equal(downloads, 2)
	assert.deepEqual([...instance._thumbnailBuffers.get(key).data], [140, 0, 0, 255])
	await instance.configUpdated({ ...instance.config, thumbnails_enabled: false })
	assert.equal(instance._thumbnailBuffers.size, 0)
	assert.equal(instance._thumbnailRenderCache.size, 0)
	assert.equal(instance._thumbnailAttempts.size, 0)
})

test('turning thumbnails off cancels an in-flight image request and clears its cache', async (t) => {
	const { instance } = harness(t)
	let startImage
	const imageStarted = new Promise((resolve) => { startImage = resolve })
	await serve(t, instance, (req, res) => {
		if (req.url.endsWith('/thumbnail')) { startImage(); return }
		res.end(JSON.stringify({ id: 8, name: { value: 'Demo' } }))
	})
	instance.presetSlots[1] = { type: 'clip', layer: 1, clip: 1, name: 'Demo' }
	const loading = instance._loadSlotThumbnail(1, null, false)
	await imageStarted
	await instance.configUpdated({ ...instance.config, thumbnails_enabled: false })
	assert.equal(await loading, false)
	assert.equal(instance._thumbnailLoads.size, 0)
	assert.equal(instance._thumbnailBuffers.size, 0)
})

test('thumbnail warmup reaches clips beyond the old 24-clip limit', { timeout: 1000 }, async (t) => {
	const { instance } = harness(t)
	for (let clip = 1; clip <= 25; clip++) {
		const slot = instance.presetSlots[clip] = { type: 'clip', layer: 1, clip }
		if (clip < 25) instance._thumbnailAttempts.set(instance._thumbnailKey(slot), Date.now() + 45000)
	}
	await new Promise((resolve) => {
		instance._loadSlotThumbnail = async (_id, slot) => {
			assert.equal(slot.clip, 25)
			resolve()
		}
		instance._scheduleThumbnailWarmup(0)
		instance._thumbnailWarmTimer.ref()
	})
})

test('ACT MGR can add and remove commands beyond the first page with encoder navigation', async (t) => {
	const { instance, act, display } = harness(t, { control_slot_count: 3 })
	const slot = instance.presetSlots[1] = { type: 'column', column: 2, name: 'Main', extraActions: [
		{ address: '/test/1', label: 'First' }, { address: '/test/2', label: 'Second' }, { address: '/test/3', label: 'Third' },
	] }
	instance._controlPanelActive = true
	instance._addActionArmed = true
	instance._machineSelections[1].type = 'column'
	instance._machineSelections[1].column = { column: 9 }
	instance._getColumnLabel = async () => 'Col9'
	await act('preset_slot_trigger', 1)
	await act('arena_control_slot_rotate', 1, { direction: 'left' })
	assert.match(display('arena_control_slot', 1).text, /ADD/)
	await act('arena_control_slot_press', 1)
	assert.equal(slot.extraActions.length, 4)
	assert.match(display('arena_control_slot', 1).text, /Col9/)
	await act('arena_control_slot_press', 1)
	assert.equal(slot.extraActions.length, 4)
	assert.equal(display('arena_control_slot', 1).text, 'REMOVE?')
	await act('arena_control_slot_press', 1, { phase: 'hold' })
	assert.equal(slot.extraActions.length, 3)
})

async function waitForPanel(panel) {
	while (panel.session?.loading) await new Promise((resolve) => setTimeout(resolve, 5))
}

async function flushParameters(panel) {
	clearTimeout(panel.session.timer)
	panel.session.timer = null
	await panel.send(panel.session)
}

const sampleClip = (id, name) => ({
	id, name: { value: name },
	video: {
		description: 'Source',
		sourceparams: { Amount: { id: 90, valuetype: 'ParamRange', min: 0, max: 1, value: 0.4 } },
		effects: [{ name: 'FX', params: { Fire: { id: 91, valuetype: 'ParamEvent' } } }],
	},
})

test('FX keeps repeated effects individually controllable after reordering', async (t) => {
	const { instance } = harness(t)
	const clip = sampleClip(42, 'Test')
	const mirror = (id) => ({ name: 'Mirror', params: { X: { id, valuetype: 'ParamRange', min: 0, max: 1, value: 0.4 } } })
	clip.video.effects = [mirror(101), mirror(102)]
	await serve(t, instance, (_req, res) => res.end(JSON.stringify(clip)))
	const slot = instance.presetSlots[1] = { type: 'clip', layer: 1, clip: 1, name: 'Test' }
	const panel = instance._clipActionPanel
	await panel.open(1, 'configure')
	const mirrors = [...panel.session.parameters.values()].filter((param) => param.name === 'X')
	assert.deepEqual(mirrors.map((param) => [param.group, param.oscPath]), [
		['Mirror 1', 'video/effects/mirror/effect/x'], ['Mirror 2', 'video/effects/mirror2/effect/x'],
	])
	const selected = mirrors[0]
	panel.session.saved = [{ id: selected.id, key: selected.key, clipId: clip.id }]
	panel.saveSettings(panel.session, true)
	clip.video.effects.reverse()
	await panel.open(1, 'live')
	assert.equal(panel.entries(panel.session)[1].id, slot.clipActions[0].id)
	const sent = []
	instance._sendOSC = async (address) => sent.push(address)
	panel.rotate(2, 4, 1, 0.01, 0.03)
	await flushParameters(panel)
	assert.deepEqual(sent, ['/composition/layers/1/clips/1/video/effects/mirror2/effect/x'])
})

test('FX setup groups controls and sends only OSC after explicit enable', { timeout: 3000 }, async (t) => {
	const { instance, act, display } = harness(t, { control_slot_count: 4 })
	const clip = sampleClip(42, 'Test')
	clip.video.sourceparams.Width = { id: 92, valuetype: 'ParamRange', min: 0, max: 1, value: 0.6 }
	await serve(t, instance, (req, res) => {
		assert.equal(req.method, 'GET')
		res.end(JSON.stringify(clip))
	})
	const slot = instance.presetSlots[1] = { type: 'clip', layer: 1, clip: 1, name: 'Test' }
	const panel = instance._clipActionPanel
	const sent = []
	const variables = {}
	instance.setVariableValues = (values) => Object.assign(variables, values)
	instance._sendOSC = async (address, args, machine) => sent.push({ address, args, machine })
	const press = (position, phase = 'press') => act('arena_control_slot_press', position, { phase })
	const tap = async (position) => {
		await press(position, 'down')
		await press(position, 'release')
	}
	await act('arena_control_panel_activate', 1)
	await press(3)
	await act('preset_slot_trigger', 1)
	assert.equal(slot.clipFx, undefined)
	assert.equal(display('arena_control_slot', 1).text, 'AUTOSTART\nOFF')
	await tap(1)
	assert.equal(display('arena_control_slot', 1).text, 'AUTOSTART\nON')
	await tap(1)
	await tap(2)
	assert.match(display('arena_control_slot', 1).text, /^Source/)
	const rotate = (position, direction = 'right') => act('arena_control_slot_rotate', position, { direction })
	await rotate(2)
	assert.match(display('arena_control_slot', 2).text, /Width\n0.6 · ADD/)
	await rotate(2, 'left')
	await tap(2)
	assert.equal(panel.session.saved.length, 1)
	assert.match(display('arena_control_slot', 2).text, /Amount\n0.4 · ✓ ADDED/)
	await press(2)
	assert.equal(display('arena_control_slot', 2).text, 'REMOVE?')
	await press(2)
	assert.equal(panel.session.saved.length, 0)
	await tap(2)
	await press(2, 'down')
	await press(2, 'hold')
	await press(2, 'release')
	assert.equal(panel.session.saved.length, 0)
	await tap(2)
	await rotate(1)
	assert.match(display('arena_control_slot', 1).text, /^FX/)
	assert.match(display('arena_control_slot', 2).text, /^Fire\nTRIGGER · ADD/)
	await tap(2)
	await tap(4)
	assert.equal(panel.session.saved.length, 2)
	await tap(3)
	assert.equal(slot.clipActions.length, 2)
	assert.deepEqual(sent, [])
	assert.equal((await display('preset_slot', 1)).text, 'Test')
	await act('arena_control_panel_activate', 1, { mode: 'off' })
	assert.equal(variables.arena_control_panel_active, '0')
	await act('preset_slot_trigger', 1)
	await waitForPanel(panel)
	assert.equal(variables.arena_control_panel_active, '1')
	assert.equal((await display('preset_slot', 1)).bgcolor, instance._rgb(0, 140, 50))
	panel.session.blink = false
	assert.notEqual((await display('preset_slot', 1)).bgcolor, instance._rgb(0, 140, 50))
	assert.deepEqual(sent, [])
	await press(1)
	await press(2)
	await press(2)
	await flushParameters(panel)
	assert.equal(sent[0].address, '/composition/layers/1/clips/1/connect')
	assert.equal(sent[1].address, '/composition/layers/1/clips/1/video/source/source/amount')
	assert.equal(sent[1].args[0].value, 'a')
	assert.ok(Math.abs(sent[1].args[1].value - 0.42) < 1e-10)
	await press(4)
	await press(3)
	await flushParameters(panel)
	assert.deepEqual(sent[2], { address: '/composition/layers/1/clips/1/video/effects/fx/effect/fire', args: [{ type: 'i', value: 1 }], machine: 1 })
	await act('preset_slot_clear', 1)
	assert.equal(variables.arena_control_panel_active, '0')
	assert.equal(panel.session, null)
})

test('CLIPFX switches targets, leaves ordinary buttons available, and autostarts only on opening', { timeout: 3000 }, async (t) => {
	const { instance, act } = harness(t)
	await serve(t, instance, (req, res) => {
		const column = Number(req.url.split('/').at(-1))
		res.end(JSON.stringify(sampleClip(column, `Clip ${column}`)))
	})
	const legacy = { address: '/test/extra', args: [] }
	instance.presetSlots = {
		1: { type: 'clip', layer: 1, clip: 1, name: 'Clip 1', clipFx: { enabled: true, autostart: false } },
		2: { type: 'clip', layer: 1, clip: 2, name: 'Clip 2', clipFx: { enabled: true, autostart: true }, extraActions: [legacy] },
		3: { type: 'column', column: 3, name: 'Standby' },
	}
	const panel = instance._clipActionPanel
	const sent = []
	instance._sendOSC = async (address) => sent.push(address)
	const trigger = (slot) => act('preset_slot_trigger', slot)
	await trigger(1)
	const first = panel.session
	await trigger(3)
	assert.equal(panel.session, first)
	await trigger(1)
	assert.equal(panel.session, null)
	await trigger(1)
	await trigger(2)
	await waitForPanel(panel)
	assert.notEqual(panel.session, first)
	assert.equal(panel.session.slotId, 2)
	assert.deepEqual(sent, ['/composition/columns/3/connect', '/composition/layers/1/clips/2/connect'])
	await trigger(2)
	assert.equal(panel.session, null)
	await trigger(2)
	await act('arena_control_panel_activate', 1)
	assert.equal(panel.session, null)
	assert.equal(instance._controlPanelActive, true)
	await new Promise((resolve) => setTimeout(resolve, 20))
	assert.equal(sent.length, 2)
})

test('two panel keys can reach CLIPFX setup and return a configured clip to simple mode', async (t) => {
	const { instance, act, display } = harness(t, { control_slot_count: 2 })
	await serve(t, instance, (_req, res) => res.end(JSON.stringify(sampleClip(42, 'Test'))))
	const slot = instance.presetSlots[1] = { type: 'clip', layer: 1, clip: 1, name: 'Test' }
	const sent = []
	instance._sendOSC = async (address) => sent.push(address)
	const press = (position) => act('arena_control_slot_press', position)
	await act('arena_control_panel_activate', 1)
	await press(2)
	await press(2)
	assert.match(display('arena_control_slot', 1).text, /CLIPFX/)
	await press(1)
	await act('preset_slot_trigger', 1)
	await press(2)
	await press(1)
	await press(1)
	assert.match(display('arena_control_slot', 1).text, /Amount\n0.4 · ✓ ADDED/)
	await press(2)
	assert.match(display('arena_control_slot', 1).text, /^FX\nFire/)
	await press(2)
	assert.match(display('arena_control_slot', 1).text, /ADD\nPARAMETER/)
	await press(2)
	assert.equal(display('arena_control_slot', 1).text, 'ENABLE\nFX MODE')
	await press(1)
	assert.equal(slot.clipActions.length, 1)
	assert.equal(display('arena_control_slot', 1).text, 'SIMPLE\nMODE')
	await press(1)
	await act('preset_slot_trigger', 1)
	assert.equal(instance._clipActionPanel.session, null)
	assert.equal(slot.clipFx.enabled, false)
	assert.equal(slot.clipActions.length, 1)
	assert.deepEqual(sent, ['/composition/layers/1/clips/1/connect'])
})

test('FX BACK steps through earlier pages and a return to tools keeps NEXT last', async (t) => {
	const { instance, display, act } = harness(t, { control_slot_count: 4 })
	const clip = sampleClip(42, 'Test')
	clip.video.sourceparams = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [
		`Option ${i + 1}`, { id: 100 + i, valuetype: 'ParamBoolean', value: false },
	]))
	clip.video.effects = []
	await serve(t, instance, (_req, res) => res.end(JSON.stringify(clip)))
	const panel = instance._clipActionPanel
	instance.presetSlots[1] = { type: 'clip', layer: 1, clip: 1, name: 'Test' }
	await panel.open(1, 'configure')
	panel.session.saved = [...panel.session.parameters.values()].map(({ key, id, name, group }) => ({ key, id, name, group, clipId: clip.id }))
	panel.saveSettings(panel.session, true)
	await panel.open(1, 'live')
	const nav = () => act('arena_control_slot_press', 4)
	assert.match(display('arena_control_slot', 4).text, /^1\/3\nNEXT/)
	await nav()
	await nav()
	assert.match(display('arena_control_slot', 4).text, /^3\/3\n← BACK/)
	await nav()
	assert.match(display('arena_control_slot', 4).text, /^2\/3\n← BACK/)
	await nav()
	assert.equal(panel.session.mode, 'live')
	assert.match(display('arena_control_slot', 4).text, /^1\/3\nNEXT/)
	await act('arena_control_panel_activate', 1)
	assert.equal(panel.session, null)
	assert.match(display('arena_control_slot', 4).text, /NEXT/)
	assert.doesNotMatch(display('arena_control_slot', 1).text, /NEXT/)
})

test('FX encoder history stays bounded as clips change', (t) => {
	const { instance } = harness(t)
	for (let i = 0; i < 12000; i++) instance._calcVelocityStep(`clip-action:${i}:opacity`, 0.003, 0.02)
	assert.equal(instance._velocityLastPress.size, 512)
	assert.equal(instance._velocityLastPress.has('clip-action:0:opacity'), false)
})

test('alternating FX rotary changes share one queued operation per parameter until a button event', (t) => {
	const { instance } = harness(t)
	const panel = instance._clipActionPanel
	const session = { pending: [], sending: true }
	for (let i = 0; i < 1500; i++) panel.queue(session, i % 2, { ticks: 1, step: 0.005 })
	assert.equal(session.pending.length, 2)
	assert.deepEqual(session.pending.map(({ ticks }) => ticks), [750, 750])
	panel.queue(session, 99, { press: true })
	panel.queue(session, 0, { ticks: -1, step: -0.005 })
	assert.deepEqual(session.pending.map(({ id }) => id), [0, 1, 99, 0])
	for (let i = 0; i < 300; i++) panel.queue(session, 99, { press: true })
	assert.equal(session.pending.length, 128)
})
