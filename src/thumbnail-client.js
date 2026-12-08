'use strict'

const http = require('node:http')

const MAX_THUMBNAIL_BYTES = 5 * 1024 * 1024
const MAX_JSON_BYTES = 64 * 1024 * 1024
const MAX_ITEM_JSON_BYTES = 2 * 1024 * 1024

function request(host, port, path, { accept, limit, timeoutMs = 2500, signal }) {
	return new Promise((resolve, reject) => {
		const req = http.get({
			host, port: Number(port) || 8080, path, agent: false,
			headers: { Accept: accept, 'Cache-Control': 'no-cache' },
			signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
		}, (res) => {
			if (res.statusCode < 200 || res.statusCode >= 300) {
				res.resume()
				const error = new Error(`REST ${path} returned HTTP ${res.statusCode}`)
				error.status = res.statusCode
				reject(error)
				return
			}
			const tooLarge = () => new Error(`REST response for ${path} exceeds ${limit} bytes`)
			res.on('error', reject)
			if (Number(res.headers['content-length']) > limit) {
				req.destroy(tooLarge())
				return
			}
			const chunks = []
			let size = 0
			res.on('data', (chunk) => {
				if (size + chunk.length > limit) {
					req.destroy(tooLarge())
					return
				}
				size += chunk.length
				chunks.push(chunk)
			})
			res.on('end', () => resolve(Buffer.concat(chunks, size)))
		})
		req.on('error', reject)
	})
}

const clipPath = (layer, clip) => `/api/v1/composition/layers/${Number(layer)}/clips/${Number(clip)}`
const fetchJson = async (host, port, path, timeoutMs, signal, limit = MAX_ITEM_JSON_BYTES) =>
	JSON.parse(await request(host, port, path, { accept: 'application/json', limit, timeoutMs, signal }))

async function fetchClipThumbnail(host, port, layer, clip, timeoutMs = 2500, clipId, signal) {
	const path = Number.isSafeInteger(clipId) ? `/api/v1/composition/clips/by-id/${clipId}` : clipPath(layer, clip)
	const image = await request(host, port, `${path}/thumbnail`, { accept: 'image/png', limit: MAX_THUMBNAIL_BYTES, timeoutMs, signal })
	return image.toString('base64')
}

async function fetchClip(host, port, layer, clip, timeoutMs = 1500, signal) {
	return fetchJson(host, port, clipPath(layer, clip), timeoutMs, signal)
}

function fetchColumn(host, port, column, timeoutMs = 700) {
	return fetchJson(host, port, `/api/v1/composition/columns/${Number(column)}`, timeoutMs)
}

function fetchSelectedClip(host, port, timeoutMs = 700) {
	return fetchJson(host, port, '/api/v1/composition/clips/selected', timeoutMs)
}

function fetchSelectedLayer(host, port, timeoutMs = 1000) {
	return fetchJson(host, port, '/api/v1/composition/layers/selected', timeoutMs, undefined, MAX_JSON_BYTES)
}

module.exports = { fetchClipThumbnail, fetchClip, fetchColumn, fetchSelectedClip, fetchSelectedLayer, MAX_THUMBNAIL_BYTES }
