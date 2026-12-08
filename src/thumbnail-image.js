const { PNG } = require('pngjs')

// Arena thumbnails are small. Put a pixel limit before invoking the decoder
// because highly compressible PNGs can have a tiny body but a huge raster.
const MAX_SOURCE_PIXELS = 1024 * 1024
const MAX_SOURCE_SIDE = 4096
const PREVIEW_WIDTH = 180
const PREVIEW_HEIGHT = 105

function isBlack(data) {
	for (let i = 0; i < data.length; i += 4) {
		if (data[i + 3] && (data[i] > 8 || data[i + 1] > 8 || data[i + 2] > 8)) return false
	}
	return true
}

async function prepareThumbnail(encoded) {
	const bytes = Buffer.from(encoded, 'base64')
	if (bytes.length < 33 || bytes.readUInt32BE(0) !== 0x89504e47 || bytes.toString('ascii', 12, 16) !== 'IHDR') {
		throw new Error('Invalid Arena thumbnail PNG')
	}
	const width = bytes.readUInt32BE(16)
	const height = bytes.readUInt32BE(20)
	if (!width || !height || width > MAX_SOURCE_SIDE || height > MAX_SOURCE_SIDE || width * height > MAX_SOURCE_PIXELS) {
		throw new Error('Arena thumbnail exceeds the PNG pixel limit')
	}
	const source = await new Promise((resolve, reject) => {
		new PNG().parse(bytes, (error, png) => error ? reject(error) : resolve(png))
	})
	const scale = Math.min(1, PREVIEW_WIDTH / width, PREVIEW_HEIGHT / height)
	const w = Math.max(1, Math.round(width * scale))
	const h = Math.max(1, Math.round(height * scale))
	const data = Buffer.alloc(w * h * 4)
	for (let y = 0; y < h; y++) {
		for (let x = 0; x < w; x++) {
			const src = (Math.floor(y * height / h) * width + Math.floor(x * width / w)) * 4
			data.writeUInt32BE(source.data.readUInt32BE(src), (y * w + x) * 4)
		}
	}
	return { width: w, height: h, data, black: isBlack(data) }
}

function renderThumbnail(source, width, height) {
	const out = Buffer.alloc(width * height * 4)
	const scale = Math.max(width / source.width, height / source.height)
	const offsetX = (width - source.width * scale) / 2
	const offsetY = (height - source.height * scale) / 2
	for (let y = 0; y < height; y++) {
		const sy = Math.min(source.height - 1, Math.max(0, Math.floor((y - offsetY) / scale)))
		for (let x = 0; x < width; x++) {
			const sx = Math.min(source.width - 1, Math.max(0, Math.floor((x - offsetX) / scale)))
			const src = (sy * source.width + sx) * 4
			const dest = (y * width + x) * 4
			out[dest] = source.data[src + 3]
			out[dest + 1] = source.data[src]
			out[dest + 2] = source.data[src + 1]
			out[dest + 3] = source.data[src + 2]
		}
	}
	return out.toString('base64')
}

module.exports = { prepareThumbnail, renderThumbnail }
