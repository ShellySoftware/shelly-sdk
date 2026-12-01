export type SettingValue = string | number | boolean | string[];

export interface Permission {
	kind: "volume" | "remote" | "device" | "public" | "domain" | "jobs" | "notify" | "network";
	target: string | null;
}

export type Setting =
	| { kind: "volume" }
	| { kind: "number"; min: number; max: number; default: number }
	| { kind: "toggle" }
	| { kind: "choice"; options: string[] }
	| { kind: "folders" }
	| { kind: "secret" }

export interface ProjectConfig {
	id: string;
	name?: string | { en: string; ru: string }
	description?: string | { en: string; ru: string }
	permissions?: Permission[];
	settings?: Record<string, Setting>;
	ui?: { framework?: "react" | "vue"; build?: string; output?: string }
}

export declare function defineProject(config: ProjectConfig): ProjectConfig;

export declare const allow: {
	volume(name: string): Permission;
	remote(name: string): Permission;
	device(name: string): Permission;
	public(): Permission;
	domain(): Permission;
	jobs(): Permission;
	notifications(): Permission;
	network(host: string): Permission;
}

export declare const setting: {
	volume(): Setting;
	number(options: { min: number; max: number; default: number }): Setting;
	toggle(): Setting;
	choice(options: string[]): Setting;
	folders(): Setting;
	secret(): Setting;
}

export declare const settings: Readonly<Record<string, any>>;

export declare const project: Readonly<{ id: string; version: string; address: string }>;

export interface FileEntry {
	name: string;
	path: string;
	kind: "file" | "folder";
	size: number;
	changedAt: number;
}

export interface FileChange {
	kind: "added" | "changed" | "removed";
	path: string;
	entry: FileEntry | null;
}

export interface Volume {
	name: string;
	watch(path: string, handler: (change: FileChange) => unknown): () => void;
	list(path?: string): Promise<FileEntry[]>;
	read(path: string): Promise<Uint8Array>;
	write(path: string, data: Uint8Array | string): Promise<void>;
	move(from: string, to: string): Promise<void>;
	remove(path: string): Promise<void>;
	info(path: string): Promise<FileEntry | null>;
}

export interface Bucket {
	name: string;
	list(path?: string): Promise<FileEntry[]>;
	read(path: string): Promise<Uint8Array>;
	write(path: string, data: Uint8Array | string): Promise<void>;
	move(from: string, to: string): Promise<void>;
	remove(path: string): Promise<void>;
	info(path: string): Promise<FileEntry | null>;
}

export declare const storage: {
	volume(name: string): Volume;
	remote(name: string): Bucket;
}

export interface Request {
	method: string;
	path: string;
	params: Record<string, string>;
	query: Record<string, string>;
	body: any;
	rawBody: Uint8Array | null;
	headers: Record<string, string>;
	cookies: Record<string, string>;
	ip: string | null;
	isOwner: boolean;
}

export type Cookie = string | null | { value: string | null; maxAge?: number }

export interface Answer {
	status?: number;
	headers?: Partial<Record<"content-type" | "cache-control" | "content-disposition" | "location", string>>;
	cookies?: Record<string, Cookie>;
	body?: unknown;
}

export declare class HttpError extends Error {
	readonly status: number;
}

type Handler = (request: Request) => unknown;

export interface Socket {
	readonly id: string;
	readonly path: string;
	readonly params: Record<string, string>;
	readonly query: Record<string, string>;
	readonly ip: string | null;
	readonly isOwner: boolean;
	readonly isOpen: boolean;
	send(event: string, data?: unknown): void;
	on<Data = unknown>(event: string, handler: (data: Data) => unknown): () => void;
	onClose(handler: () => unknown): () => void;
	close(): void;
}

export declare const http: {
	get(path: string, handler: Handler): void;
	post(path: string, handler: Handler): void;
	put(path: string, handler: Handler): void;
	delete(path: string, handler: Handler): void;
	socket(path: string, handler: (socket: Socket) => unknown): void;
	error(status: number, text?: string): HttpError;
	file(volume: Volume, path: string): unknown;
	respond(answer: Answer): unknown;
}

export declare const database: {
	all<Row = Record<string, unknown>>(sql: string, ...values: unknown[]): Promise<Row[]>;
	get<Row = Record<string, unknown>>(sql: string, ...values: unknown[]): Promise<Row | null>;
	run(sql: string, ...values: unknown[]): Promise<{ changes: number; lastId: number }>;
	transaction<Result>(run: () => Promise<Result>): Promise<Result>;
	migrate(folder: string): Promise<void>;
}

export declare const store: {
	get<Value = unknown>(key: string): Promise<Value | null>;
	set(key: string, value: unknown): Promise<void>;
	remove(key: string): Promise<void>;
}

export declare const password: {
	hash(text: string): Promise<string>;
	check(text: string, hash: string): Promise<boolean>;
}

export declare const jobs: {
	every(name: string, interval: string, handler: () => unknown): void;
	cron(name: string, expression: string, handler: () => unknown): void;
}

export interface DiskEvent {
	type: "pool" | "disk" | "replaced";
	pool: string;
	state: "online" | "degraded" | "faulted" | "warning" | "failing";
	disk: { id: string; model: string; serial: string } | null;
	at: number;
}

export declare const server: {
	on(name: "disk", handler: (event: DiskEvent) => unknown): void;
}

export interface LiveOptions {
	isPublic?: boolean;
}

export declare const live: {
	send(channel: string, data: unknown, options?: LiveOptions): void;
}

export declare const notifications: {
	send(text: string): Promise<void>;
}

export declare const log: {
	info(text: string): void;
	warn(text: string): void;
	error(text: string): void;
}

export interface DevicePlayback {
	state: "playing" | "paused" | "buffering" | "stopped" | "idle";
	title: string | null;
	position: number | null;
	duration: number | null;
	volume: number | null;
}

export type DeviceSource = string | { url: string; title?: string } | { volume: Volume | string; path: string; title?: string }

export interface Device {
	readonly name: string;
	status(): Promise<DevicePlayback>;
	play(source: DeviceSource): Promise<void>;
	pause(): Promise<void>;
	resume(): Promise<void>;
	stop(): Promise<void>;
	seek(seconds: number): Promise<void>;
	volume(level: number): Promise<void>;
}

export declare const devices: {
	get(name: string): Device;
}