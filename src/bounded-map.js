// Map which drops the least recently used entries when its budget is exhausted.
class BoundedMap extends Map {
	constructor(limit, cost = () => 1) {
		super()
		this.limit = limit
		this.cost = cost
		this.used = 0
	}

	get(key) {
		const value = super.get(key)
		if (super.has(key)) {
			super.delete(key)
			super.set(key, value)
		}
		return value
	}

	set(key, value) {
		this.delete(key)
		const size = this.cost(value)
		if (size > this.limit) return this
		while (this.used + size > this.limit) this.delete(this.keys().next().value)
		super.set(key, value)
		this.used += size
		return this
	}

	delete(key) {
		if (!super.has(key)) return false
		this.used -= this.cost(super.get(key))
		return super.delete(key)
	}

	clear() {
		super.clear()
		this.used = 0
	}
}

module.exports = { BoundedMap }
