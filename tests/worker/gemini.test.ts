import {
	afterEach,
	beforeEach,
	describe,
	expect,
	type Mock,
	spyOn,
	test,
} from "bun:test";
import {
	createGeminiClient,
	GeminiError,
	type GeminiErrorKind,
} from "../../src/worker/gemini";

const API_KEY = "test-api-key";
const MODEL = "gemini-test";
const START_URL =
	"https://generativelanguage.googleapis.com/upload/v1beta/files";
// アップロードの開始の応答で Gemini が返す送り先（実物は upload_id 付きの URL）
const UPLOAD_URL = `${START_URL}?upload_id=test-upload`;
// アップロードの前にこちらで決めるファイルの ID（createFileId を差し替えて固定する）
const FILE_ID = "test-file";
const FILE_NAME = `files/${FILE_ID}`;
const FILE_URL = `https://generativelanguage.googleapis.com/v1beta/${FILE_NAME}`;
const FILE_URI = FILE_URL;
const GENERATE_URL = `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`;
const MIME_TYPE = "image/png";
const PROMPT = "学年暦を読んでください";
const RESPONSE_JSON_SCHEMA = { type: "object" };
const ANSWER = { fiscalYear: 2049, fridays: [] };

type Stage = "start" | "upload" | "state" | "generate" | "delete";
// 偽物の fetch が返す応答。投げれば、通信の失敗・時間切れとして fetch が失敗する
type Reply = () => Response;
type Call = {
	stage: Stage;
	url: string;
	method: string;
	headers: Headers;
	body: BodyInit | null | undefined;
	// fetch に渡した signal の時間切れ（ミリ秒）。AbortSignal.timeout の引数から読む
	timeoutMs: number | undefined;
};

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

// Google の API に共通のエラーの本文。reason は error.details[].reason に入る
function errorResponse(status: number, reason?: string): Response {
	return jsonResponse(
		{
			error: {
				code: status,
				message: "エラー",
				status: "INVALID_ARGUMENT",
				details: reason
					? [
							{
								"@type": "type.googleapis.com/google.rpc.ErrorInfo",
								reason,
								domain: "googleapis.com",
							},
						]
					: [],
			},
		},
		status,
	);
}

function fileResponse(state: "PROCESSING" | "ACTIVE" | "FAILED") {
	return { name: FILE_NAME, uri: FILE_URI, mimeType: MIME_TYPE, state };
}

function generateResponse(texts: string[], finishReason = "STOP") {
	return jsonResponse({
		candidates: [
			{
				content: { role: "model", parts: texts.map((text) => ({ text })) },
				finishReason,
			},
		],
	});
}

function timeoutError() {
	return new DOMException("The operation timed out.", "TimeoutError");
}

// ヘッダーは 200 で返ったが、本文を受け取る途中で時間切れになる応答
function bodyTimeoutResponse(): Response {
	return new Response(
		new ReadableStream({
			start(controller) {
				controller.error(timeoutError());
			},
		}),
		{ status: 200, headers: { "content-type": "application/json" } },
	);
}

const timeoutOfSignal = new WeakMap<AbortSignal, number>();
let timeoutSpy: Mock<typeof AbortSignal.timeout>;
let consoleErrorSpy: Mock<typeof console.error>;

beforeEach(() => {
	// 本物の時間切れのタイマーを動かさず、何ミリ秒を指定したかだけを残す（時間切れは偽物の fetch が投げて再現する）
	timeoutSpy = spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
		const signal = new AbortController().signal;
		timeoutOfSignal.set(signal, ms);
		return signal;
	});
	// 失敗のログ（writeLog）でテストの出力を埋めない
	consoleErrorSpy = spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
	timeoutSpy.mockRestore();
	consoleErrorSpy.mockRestore();
});

// 段階ごとの応答を差し替えられる偽物の Gemini。省略した段階は成功の応答を返す。
// states は状態の確認（GET）の応答を呼ばれた順に返す
function fakeGemini(
	replies: {
		start?: Reply;
		upload?: Reply;
		states?: Reply[];
		generate?: Reply;
		delete?: Reply;
	} = {},
) {
	const calls: Call[] = [];
	const sleeps: number[] = [];
	let stateIndex = 0;

	function stageOf(url: string, method: string): Stage {
		if (url === START_URL) return "start";
		if (url === UPLOAD_URL) return "upload";
		if (url === GENERATE_URL) return "generate";
		if (url === FILE_URL && method === "GET") return "state";
		if (url === FILE_URL && method === "DELETE") return "delete";
		throw new Error(`想定していない送り先です: ${method} ${url}`);
	}

	function replyOf(stage: Stage): Reply {
		switch (stage) {
			case "start":
				return (
					replies.start ??
					(() =>
						new Response(null, {
							status: 200,
							headers: { "x-goog-upload-url": UPLOAD_URL },
						}))
				);
			case "upload":
				return (
					replies.upload ??
					(() => jsonResponse({ file: fileResponse("ACTIVE") }))
				);
			case "state": {
				const reply = replies.states?.[stateIndex];
				stateIndex++;
				if (!reply) {
					throw new Error("状態の確認の応答を用意していません");
				}
				return reply;
			}
			case "generate":
				return (
					replies.generate ?? (() => generateResponse([JSON.stringify(ANSWER)]))
				);
			case "delete":
				return replies.delete ?? (() => jsonResponse({}));
		}
	}

	async function fetch(url: string, init: RequestInit): Promise<Response> {
		const method = init.method ?? "GET";
		const stage = stageOf(url, method);
		calls.push({
			stage,
			url,
			method,
			// Workers の型の RequestInit を Bun の Headers に渡すため、型だけを合わせる
			headers: new Headers(
				init.headers as ConstructorParameters<typeof Headers>[0],
			),
			body: init.body,
			timeoutMs: init.signal ? timeoutOfSignal.get(init.signal) : undefined,
		});
		return replyOf(stage)();
	}

	const client = createGeminiClient({
		apiKey: API_KEY,
		model: MODEL,
		fetch,
		createFileId: () => FILE_ID,
		sleep: async (ms) => {
			sleeps.push(ms);
		},
	});

	return {
		calls,
		sleeps,
		callsOf: (stage: Stage) => calls.filter((call) => call.stage === stage),
		read: (bytes: ArrayBuffer = new Uint8Array([1, 2, 3]).buffer) =>
			client.generateJsonFromFile({
				bytes,
				mimeType: MIME_TYPE,
				prompt: PROMPT,
				responseJsonSchema: RESPONSE_JSON_SCHEMA,
			}),
	};
}

async function expectGeminiError(
	promise: Promise<unknown>,
	kind: GeminiErrorKind,
) {
	const error = await promise.then(
		() => undefined,
		(thrown: unknown) => thrown,
	);
	expect(error).toBeInstanceOf(GeminiError);
	expect((error as GeminiError).kind).toBe(kind);
}

describe("generateJsonFromFile", () => {
	describe("送る内容", () => {
		test("アップロードの開始で、API キー・ファイルの大きさ・形式をヘッダーで送る", async () => {
			const gemini = fakeGemini();

			await gemini.read(new Uint8Array(1234).buffer);

			const [start] = gemini.callsOf("start");
			expect(start?.method).toBe("POST");
			expect(start?.headers.get("x-goog-api-key")).toBe(API_KEY);
			expect(start?.headers.get("x-goog-upload-protocol")).toBe("resumable");
			expect(start?.headers.get("x-goog-upload-command")).toBe("start");
			expect(start?.headers.get("x-goog-upload-header-content-length")).toBe(
				"1234",
			);
			expect(start?.headers.get("x-goog-upload-header-content-type")).toBe(
				MIME_TYPE,
			);
		});

		test("アップロードの開始で、こちらで決めたファイルの名前と表示名を本文で送る", async () => {
			const gemini = fakeGemini();

			await gemini.read();

			const [start] = gemini.callsOf("start");
			expect(JSON.parse(String(start?.body))).toEqual({
				file: { name: FILE_NAME, display_name: "academic-calendar" },
			});
		});

		test("開始の応答の x-goog-upload-url に、ファイルのバイト列をそのまま送る", async () => {
			const gemini = fakeGemini();
			const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]).buffer;

			await gemini.read(bytes);

			const [upload] = gemini.callsOf("upload");
			expect(upload?.method).toBe("POST");
			expect(upload?.headers.get("x-goog-upload-command")).toBe(
				"upload, finalize",
			);
			expect(upload?.headers.get("x-goog-upload-offset")).toBe("0");
			expect(
				new Uint8Array(
					await new Response(
						upload?.body as ConstructorParameters<typeof Response>[0],
					).arrayBuffer(),
				),
			).toEqual(new Uint8Array(bytes));
		});

		test("generateContent には、モデル名の URL に、指示文・ファイルの参照（最も高い解像度の指定つき）・答えの形だけを送る", async () => {
			const gemini = fakeGemini();

			await gemini.read();

			const [generate] = gemini.callsOf("generate");
			expect(generate?.method).toBe("POST");
			expect(generate?.headers.get("x-goog-api-key")).toBe(API_KEY);
			expect(JSON.parse(String(generate?.body))).toEqual({
				contents: [
					{
						parts: [
							{ text: PROMPT },
							{
								file_data: { mime_type: MIME_TYPE, file_uri: FILE_URI },
								media_resolution: { level: "MEDIA_RESOLUTION_ULTRA_HIGH" },
							},
						],
					},
				],
				generationConfig: {
					responseMimeType: "application/json",
					responseJsonSchema: RESPONSE_JSON_SCHEMA,
				},
			});
		});

		test("答えの JSON を読んで返す", async () => {
			const gemini = fakeGemini();

			expect(await gemini.read()).toEqual(ANSWER);
		});

		test("答えの文字が複数の部分に分かれていれば、つなげて読む", async () => {
			const text = JSON.stringify(ANSWER);
			const gemini = fakeGemini({
				generate: () => generateResponse([text.slice(0, 5), text.slice(5)]),
			});

			expect(await gemini.read()).toEqual(ANSWER);
		});
	});

	describe("ファイルの状態", () => {
		test("アップロード直後に ACTIVE なら、状態を確かめずに読ませる", async () => {
			const gemini = fakeGemini();

			await gemini.read();

			expect(gemini.callsOf("state")).toEqual([]);
			expect(gemini.callsOf("generate")).toHaveLength(1);
		});

		test("PROCESSING のあと ACTIVE になれば、1秒おきに確かめてから読ませる", async () => {
			const gemini = fakeGemini({
				upload: () => jsonResponse({ file: fileResponse("PROCESSING") }),
				states: [
					() => jsonResponse(fileResponse("PROCESSING")),
					() => jsonResponse(fileResponse("ACTIVE")),
				],
			});

			expect(await gemini.read()).toEqual(ANSWER);
			expect(gemini.callsOf("state")).toHaveLength(2);
			expect(gemini.sleeps).toEqual([1000, 1000]);
			expect(gemini.callsOf("generate")).toHaveLength(1);
		});

		test("状態が FAILED になれば unreadable にし、読ませない", async () => {
			const gemini = fakeGemini({
				upload: () => jsonResponse({ file: fileResponse("PROCESSING") }),
				states: [() => jsonResponse(fileResponse("FAILED"))],
			});

			await expectGeminiError(gemini.read(), "unreadable");
			expect(gemini.callsOf("generate")).toEqual([]);
		});

		test("10回確かめても ACTIVE にならなければ、それ以上確かめずに failed にする", async () => {
			const gemini = fakeGemini({
				upload: () => jsonResponse({ file: fileResponse("PROCESSING") }),
				states: Array.from(
					{ length: 11 },
					() => () => jsonResponse(fileResponse("PROCESSING")),
				),
			});

			await expectGeminiError(gemini.read(), "failed");
			expect(gemini.callsOf("state")).toHaveLength(10);
			expect(gemini.callsOf("generate")).toEqual([]);
		});

		test("状態の確認が時間切れ（10秒）なら、確かめ直さずに failed にする", async () => {
			const gemini = fakeGemini({
				upload: () => jsonResponse({ file: fileResponse("PROCESSING") }),
				states: [
					() => {
						throw timeoutError();
					},
					() => jsonResponse(fileResponse("ACTIVE")),
				],
			});

			await expectGeminiError(gemini.read(), "failed");
			const states = gemini.callsOf("state");
			expect(states).toHaveLength(1);
			expect(states[0]?.timeoutMs).toBe(10_000);
		});
	});

	describe("失敗の分け方", () => {
		test.each(["start", "upload", "generate"] as const)(
			"%s で 429 なら rateLimited",
			async (stage) => {
				const gemini = fakeGemini({ [stage]: () => errorResponse(429) });

				await expectGeminiError(gemini.read(), "rateLimited");
			},
		);

		test.each([
			["start", 401],
			["start", 403],
			["generate", 401],
			["generate", 403],
		] as const)("%s で %d なら notConfigured", async (stage, status) => {
			const gemini = fakeGemini({ [stage]: () => errorResponse(status) });

			await expectGeminiError(gemini.read(), "notConfigured");
		});

		test("生成で 404（モデル名が違う）なら notConfigured", async () => {
			const gemini = fakeGemini({ generate: () => errorResponse(404) });

			await expectGeminiError(gemini.read(), "notConfigured");
		});

		test.each([
			["start", "API_KEY_INVALID"],
			["generate", "API_KEY_EXPIRED"],
		] as const)(
			"%s で 400 の理由が %s（API_KEY_ で始まる）なら notConfigured",
			async (stage, reason) => {
				const gemini = fakeGemini({
					[stage]: () => errorResponse(400, reason),
				});

				await expectGeminiError(gemini.read(), "notConfigured");
			},
		);

		test("生成で 400 の理由がキーでなければ unreadable", async () => {
			const gemini = fakeGemini({
				generate: () => errorResponse(400, "INVALID_ARGUMENT"),
			});

			await expectGeminiError(gemini.read(), "unreadable");
		});

		test("生成で 400 の本文が JSON でなければ、理由を読まずに unreadable", async () => {
			const gemini = fakeGemini({
				generate: () => new Response("Bad Request", { status: 400 }),
			});

			await expectGeminiError(gemini.read(), "unreadable");
		});

		test("アップロードの開始で 400 の理由がキーでなければ failed", async () => {
			const gemini = fakeGemini({
				start: () => errorResponse(400, "INVALID_ARGUMENT"),
			});

			await expectGeminiError(gemini.read(), "failed");
		});

		test("状態の確認で 404 なら failed", async () => {
			const gemini = fakeGemini({
				upload: () => jsonResponse({ file: fileResponse("PROCESSING") }),
				states: [() => errorResponse(404)],
			});

			await expectGeminiError(gemini.read(), "failed");
		});

		test("答えに promptFeedback.blockReason があれば unreadable", async () => {
			const gemini = fakeGemini({
				generate: () =>
					jsonResponse({ promptFeedback: { blockReason: "SAFETY" } }),
			});

			await expectGeminiError(gemini.read(), "unreadable");
		});

		test("答えの finishReason が STOP でなければ unreadable", async () => {
			const gemini = fakeGemini({
				generate: () =>
					generateResponse([JSON.stringify(ANSWER)], "MAX_TOKENS"),
			});

			await expectGeminiError(gemini.read(), "unreadable");
		});

		test("答えに文字が無ければ unreadable", async () => {
			const gemini = fakeGemini({ generate: () => generateResponse([]) });

			await expectGeminiError(gemini.read(), "unreadable");
		});

		test("答えの文字が JSON として読めなければ unreadable", async () => {
			const gemini = fakeGemini({
				generate: () => generateResponse(["{ fiscalYear: 2049"]),
			});

			await expectGeminiError(gemini.read(), "unreadable");
		});

		test("生成の応答の本文が JSON として読めなければ unreadable", async () => {
			const gemini = fakeGemini({
				generate: () => new Response("<html></html>", { status: 200 }),
			});

			await expectGeminiError(gemini.read(), "unreadable");
		});

		test("生成の応答の本文を受け取る途中で時間切れになったら、ファイルのせいではないため failed", async () => {
			const gemini = fakeGemini({ generate: bodyTimeoutResponse });

			await expectGeminiError(gemini.read(), "failed");
		});

		test.each([
			["start", 503],
			["generate", 500],
			["generate", 503],
		] as const)("%s で %d なら failed", async (stage, status) => {
			const gemini = fakeGemini({ [stage]: () => errorResponse(status) });

			await expectGeminiError(gemini.read(), "failed");
		});

		test("通信に失敗（fetch が投げる）したら failed", async () => {
			const gemini = fakeGemini({
				generate: () => {
					throw new TypeError("fetch failed");
				},
			});

			await expectGeminiError(gemini.read(), "failed");
		});

		test("アップロードの開始の応答に x-goog-upload-url が無ければ failed", async () => {
			const gemini = fakeGemini({
				start: () => new Response(null, { status: 200 }),
			});

			await expectGeminiError(gemini.read(), "failed");
			expect(gemini.callsOf("upload")).toEqual([]);
		});
	});

	describe("時間切れ", () => {
		test.each([
			["start", 30_000],
			["upload", 30_000],
			["generate", 120_000],
		] as const)(
			"%s が時間切れ（%d ミリ秒）なら failed",
			async (stage, timeoutMs) => {
				const gemini = fakeGemini({
					[stage]: () => {
						throw timeoutError();
					},
				});

				await expectGeminiError(gemini.read(), "failed");
				expect(gemini.callsOf(stage)[0]?.timeoutMs).toBe(timeoutMs);
			},
		);
	});

	describe("ファイルの削除", () => {
		test("生成が成功したら、アップロードしたファイルを消す", async () => {
			const gemini = fakeGemini();

			await gemini.read();

			const deletes = gemini.callsOf("delete");
			expect(deletes).toHaveLength(1);
			expect(deletes[0]?.headers.get("x-goog-api-key")).toBe(API_KEY);
			expect(deletes[0]?.timeoutMs).toBe(10_000);
		});

		test("生成が失敗しても、アップロードしたファイルを消す", async () => {
			const gemini = fakeGemini({ generate: () => errorResponse(503) });

			await expectGeminiError(gemini.read(), "failed");
			expect(gemini.callsOf("delete")).toHaveLength(1);
		});

		test("ファイルの状態が FAILED でも、アップロードしたファイルを消す", async () => {
			const gemini = fakeGemini({
				upload: () => jsonResponse({ file: fileResponse("FAILED") }),
			});

			await expectGeminiError(gemini.read(), "unreadable");
			expect(gemini.callsOf("delete")).toHaveLength(1);
		});

		test("消すのに失敗しても、読み取った答えを返す", async () => {
			const gemini = fakeGemini({ delete: () => errorResponse(500) });

			expect(await gemini.read()).toEqual(ANSWER);
		});

		test("削除が時間切れになっても、読み取った答えを返す", async () => {
			const gemini = fakeGemini({
				delete: () => {
					throw timeoutError();
				},
			});

			expect(await gemini.read()).toEqual(ANSWER);
		});

		test("アップロードの開始に失敗したら、ファイルはまだ無いため削除を呼ばない", async () => {
			const gemini = fakeGemini({ start: () => errorResponse(503) });

			await expectGeminiError(gemini.read(), "failed");
			expect(gemini.callsOf("delete")).toEqual([]);
		});

		// バイト列を送ったあとは、Google 側でファイルが作られたかをこちらから確かめられないため、決めておいた名前で消す
		test.each([
			["エラーが返っても", () => errorResponse(503)],
			[
				"時間切れになっても",
				() => {
					throw timeoutError();
				},
			],
			["応答の本文を受け取る途中で時間切れになっても", bodyTimeoutResponse],
		] as const)(
			"バイト列の送信で%s、決めておいた名前のファイルを消す",
			async (_, upload) => {
				const gemini = fakeGemini({ upload });

				await expectGeminiError(gemini.read(), "failed");
				const deletes = gemini.callsOf("delete");
				expect(deletes).toHaveLength(1);
				expect(deletes[0]?.url).toBe(FILE_URL);
			},
		);
	});
});
