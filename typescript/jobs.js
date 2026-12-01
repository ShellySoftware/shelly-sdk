const NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;
const INTERVAL = /^(\d+)(m|h|d)$/;
const UNIT_MS = { m: 60_000, h: 3_600_000, d: 86_400_000 }
const MIN_INTERVAL_MS = 60_000;
const MAX_TIMER_MS = 2_147_000_000;
const OUTPUT_LIMIT = 500;
const CRON_FIELDS = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 6]];
const MAX_CRON_LOOKAHEAD_MINUTES = 366 * 24 * 60;

export const registered = new Map();

const emit = event => process.stdout.write(`${JSON.stringify({ event: event.event, ...event })}\n`);

const cronField = (text, [min, max]) => {
	const values = new Set();
	for (const part of text.split(",")) {
		const match = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part);
		if (!match) throw new TypeError(`jobs.cron: wrong field ${text}`);
		const from = match[1] === "*" ? min : Number(match[2]);
		const to = match[1] === "*" ? max : match[3] !== undefined ? Number(match[3]) : match[4] ? max : from;
		const step = match[4] ? Number(match[4]) : 1;
		if (from < min || to > max || from > to || step < 1) throw new TypeError(`jobs.cron: wrong field ${text}`);
		for (let value = from; value <= to; value += step) values.add(value);
	}
	return values;
}

const parseCron = expression => {
	const fields = String(expression).trim().split(/\s+/);
	if (fields.length !== 5) throw new TypeError("jobs.cron: the expression needs five fields, like 0 3 * * *");
	return fields.map((field, index) => cronField(field, CRON_FIELDS[index]));
}

const nextCron = (fields, from) => {
	const at = new Date(from);
	at.setSeconds(0, 0);
	at.setMinutes(at.getMinutes() + 1);
	const [minutes, hours, days, months, weekdays] = fields;
	for (let step = 0; step < MAX_CRON_LOOKAHEAD_MINUTES; step += 1) {
		if (minutes.has(at.getMinutes()) && hours.has(at.getHours()) && days.has(at.getDate()) && months.has(at.getMonth() + 1) && weekdays.has(at.getDay())) return at.getTime();
		at.setMinutes(at.getMinutes() + 1);
	}
	return null;
}

const register = (name, schedule, next, handler) => {
	if (typeof name !== "string" || !NAME.test(name)) throw new TypeError(`jobs: wrong job name ${name} — use a-z, 0-9 and dashes`);
	if (registered.has(name)) throw new TypeError(`jobs: the job ${name} is already defined`);
	if (typeof handler !== "function") throw new TypeError(`jobs: the job ${name} needs a function`);
	registered.set(name, { name, schedule, next, handler, timer: null, nextRunAt: null, running: null, isEnabled: true });
}

export const jobs = {
	every(name, interval, handler) {
		const match = INTERVAL.exec(String(interval));
		const ms = match ? Number(match[1]) * UNIT_MS[match[2]] : 0;
		if (ms < MIN_INTERVAL_MS) throw new TypeError("jobs.every: the interval is like 15m, 1h or 1d, and at least 1m");
		register(name, String(interval), from => from + ms, handler);
	},
	cron(name, expression, handler) {
		const fields = parseCron(expression);
		register(name, String(expression).trim(), from => nextCron(fields, from), handler);
	}
}

const outputOf = value => (value === undefined || value === null ? "" : typeof value === "string" ? value : JSON.stringify(value)).slice(0, OUTPUT_LIMIT);

export const runJob = job => {
	if (job.running) return job.running;
	const startedAt = Date.now();
	job.running = (async () => {
		let result = "success";
		let output = "";
		try {
			output = outputOf(await job.handler());
		} catch (error) {
			result = "failed";
			output = (error instanceof Error ? error.message : String(error)).slice(0, OUTPUT_LIMIT);
		}
		const run = { name: job.name, startedAt, durationMs: Date.now() - startedAt, result, output }
		job.running = null;
		schedule(job);
		emit({ event: "job", ...run, nextRunAt: job.nextRunAt });
		return run;
	})();
	return job.running;
}

const schedule = job => {
	clearTimeout(job.timer);
	job.timer = null;
	job.nextRunAt = job.isEnabled ? job.next(Date.now()) : null;
	if (job.nextRunAt === null) return;
	const wait = () => {
		const left = job.nextRunAt - Date.now();
		job.timer = setTimeout(() => (left > MAX_TIMER_MS ? wait() : void runJob(job)), Math.min(Math.max(left, 0), MAX_TIMER_MS));
	}
	wait();
}

export const startJobs = (isAllowed, disabled) => {
	for (const job of registered.values()) {
		job.isEnabled = isAllowed && !disabled.has(job.name);
		schedule(job);
	}
	emit({ event: "jobs", jobs: [...registered.values()].map(job => ({ name: job.name, schedule: job.schedule, nextRunAt: job.nextRunAt })) });
}

export const setJobEnabled = (job, isEnabled) => {
	job.isEnabled = isEnabled;
	schedule(job);
	emit({ event: "jobs", jobs: [...registered.values()].map(item => ({ name: item.name, schedule: item.schedule, nextRunAt: item.nextRunAt })) });
}

export const notifications = {
	async send(text) {
		if (typeof text !== "string" || !text.trim()) throw new TypeError("notifications.send: the text is empty");
		emit({ event: "notify", text: text.trim().slice(0, 255) });
	}
}