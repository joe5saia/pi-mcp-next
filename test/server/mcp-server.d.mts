export declare const LEGACY_VERSION: string;
export declare const STATELESS_VERSION: string;
export declare const EVENTS_EXTENSION: string;
export declare const SKILLS_EXTENSION: string;
export declare const TASKS_EXTENSION: string;
export declare const APP_MIME_TYPE: string;
export declare const BARE_VIEW: string;
export declare const TINY_PNG: string;

export interface ReceivedRequest {
	id?: string | number;
	method: string;
	params: Record<string, any>;
	headers: Record<string, string | string[] | undefined>;
	era: "legacy" | "stateless" | "notification";
}

export interface TestTool {
	name: string;
	description?: string;
	inputSchema?: Record<string, unknown>;
	run?: (args: Record<string, any>, ctx: Record<string, any>) => unknown;
	[key: string]: unknown;
}

export interface McpTestServerOptions {
	mode?: "legacy" | "stateless" | "dual";
	/** `oauth`, or `bearer:<token>` for a fixed token. */
	auth?: string;
	name?: string;
	instructions?: string;
	exitOnInitialize?: boolean;
	/** Capabilities to leave out: tools, resources, prompts, events, skills, tasks, listen. */
	disable?: string[];
}

export declare class McpTestServer {
	constructor(options?: McpTestServerOptions);
	mode: "legacy" | "stateless" | "dual";
	url: string | undefined;
	origin: string;
	requests: ReceivedRequest[];
	tools: TestTool[];
	resources: Record<string, any>[];
	eventTypes: Record<string, any>[];
	eventLog: Record<string, any>[];
	nextPollMs: number;
	heartbeatMs: number;
	corruptSkill: boolean;
	failNext: number;
	instructions: string;
	sessions: Map<string, unknown>;
	streams: Set<unknown>;
	inFlight: Map<string, AbortController>;
	listeners: Set<{ filter: Record<string, any> }>;
	oauth: { log: string[]; registrations: Record<string, any>[]; valid: Set<string>; refresh: Set<string>; issued: number };
	received(method: string): ReceivedRequest[];
	addTool(tool: TestTool): void;
	removeTool(name: string): void;
	updateResource(uri: string, text: string): void;
	notifyPromptsChanged(): void;
	emitEvent(name: string, data: Record<string, unknown>, match?: Record<string, unknown>): { eventId: string };
	expireEvents(): void;
	terminateStreams(name: string, reason?: string): void;
	dropStreams(): void;
	silenceHeartbeats(): void;
	eventFloor: number;
	dropSessions(): void;
	expireAccessTokens(): void;
	listen(port?: number): Promise<string>;
	close(): Promise<void>;
	serveStdio(): Promise<void>;
	dispatch(method: string, ...rest: any[]): Promise<any>;
	tasks: Map<string, { task: Record<string, any>; controller: AbortController }>;
	pushTasks: boolean;
	taskPollMs: number;
	appReports: Record<string, any>[];
	probes: number;
	enableApps(html?: string): void;
	expireTask(taskId: string): void;
}
