import { z } from "zod";
import { writeLog } from "./log";

// Gemini の REST API を fetch で直接呼ぶ（SDK を入れない。依存を増やさず、テストで fetch を偽物に差し替えやすくするため）。
// 呼ぶのは generateContent。Interactions API（公式が新しい開発に勧めるもの）はベータで、答えの形が変わりうるため使わない
// （https://aistudio.google.com/docs/migrate-to-interactions ）
const API_BASE = "https://generativelanguage.googleapis.com";

// 呼び出しごとの時間切れ。HTTP の Worker には実行時間の上限が無いため、応答が返らないと admin を待たせ続ける。
// 全部が時間切れの直前に返っても、30 + 30 + 10 × 10 + 1 × 10（確かめ直しの間の待ち）+ 120 + 10 秒 = 約 5 分で終わる
// 生成を 120 秒にしたのは、実物の学年暦で gemini-3.6-flash がほとんど 60 秒以内に返り、90 秒では余裕が少なかったため。まれに数分かかる回は、時間切れにしてやり直してもらう
const TIMEOUT_MS = {
	start: 30_000,
	upload: 30_000,
	state: 10_000,
	generate: 120_000,
	delete: 10_000,
} as const;

// アップロードしたファイルが ACTIVE になるまで確かめる回数と間隔。公式は画像・PDF で待つ必要があるかを書いていないため、
// ACTIVE でなければ確かめ直す。回数は、無料プランのサブリクエストの上限（1リクエスト 50 回）に、
// 認証・DB・アップロード・生成・削除の分を残すための数（https://developers.cloudflare.com/workers/platform/limits/ ）
const STATE_CHECK_LIMIT = 10;
const STATE_CHECK_INTERVAL_MS = 1000;

// 失敗の分類。画面の文言がそれぞれ違う（routes/admin.ts でステータスと code に変える）
// - notConfigured: キーが無い・違う・失効した、モデル名が違う（admin には直せない）
// - rateLimited: 回数の上限
// - unreadable: ファイルを読めなかった（同じファイルを送り直しても変わらない）
// - failed: 混雑・時間切れ・通信の失敗など（時間をおけば通る）
export type GeminiErrorKind =
	| "notConfigured"
	| "rateLimited"
	| "unreadable"
	| "failed";

export class GeminiError extends Error {
	readonly kind: GeminiErrorKind;
	// Gemini の HTTP ステータス。通信の失敗・時間切れでは 0
	readonly status: number;

	constructor(kind: GeminiErrorKind, status: number) {
		super(`Gemini での読み取りに失敗しました（${kind}, ${status}）`);
		this.name = "GeminiError";
		this.kind = kind;
		this.status = status;
	}
}

export type GeminiClient = {
	// ファイルを Files API に送り、指示文と答えの形で読ませ、答えの JSON を返す。最後にファイルを消す。失敗は GeminiError を投げる
	generateJsonFromFile(input: {
		bytes: ArrayBuffer;
		mimeType: string;
		prompt: string;
		responseJsonSchema: object;
	}): Promise<unknown>;
};

type FetchFunction = (url: string, init: RequestInit) => Promise<Response>;

// 失敗を GeminiError にする呼び出し。削除の失敗は読み取りの失敗にしない（deleteFile）ため含めない
type RequestStage = Exclude<keyof typeof TIMEOUT_MS, "delete">;

// ログの stage（api.md の academicCalendarReadFailed）。アップロードの開始とバイト列の送信は、どちらも upload にまとめる
const LOG_STAGE = {
	start: "upload",
	upload: "upload",
	state: "wait",
	generate: "generate",
} as const satisfies Record<RequestStage, string>;

// Google の API に共通のエラーの本文（{ error: { code, message, status, details: [{ reason, ... }] } }）のうち、理由だけを読む
const errorResponseSchema = z.object({
	error: z.object({
		details: z.array(z.object({ reason: z.string().optional() })),
	}),
});

// Files API のファイル。name はこちらで決めて送ったもの（createFileId）を使うため読まない
const uploadedFileSchema = z.object({
	uri: z.string(),
	state: z.string().optional(),
});

const fileStateSchema = z.object({ state: z.string().optional() });

const generateResponseSchema = z.object({
	promptFeedback: z.object({ blockReason: z.string().optional() }).optional(),
	candidates: z
		.array(
			z.object({
				finishReason: z.string().optional(),
				content: z
					.object({
						parts: z
							.array(z.object({ text: z.string().optional() }))
							.optional(),
					})
					.optional(),
			}),
		)
		.optional(),
});

function parseJsonOrNull(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return null;
	}
}

async function readErrorReason(res: Response): Promise<string> {
	// 本文が JSON でない・details が無いときは、理由を読まずにステータスだけで分ける（本文を読む失敗で分類を変えない）
	const parsed = errorResponseSchema.safeParse(
		await res.json().catch(() => null),
	);
	if (!parsed.success) {
		return "";
	}
	return (
		parsed.data.error.details.find((detail) => detail.reason !== undefined)
			?.reason ?? ""
	);
}

// 上の行から順に当てはめる（https://aistudio.google.com/docs/api-errors ）
function classifyErrorStatus(
	stage: RequestStage,
	status: number,
	errorReason: string,
): GeminiErrorKind {
	if (status === 429) {
		return "rateLimited";
	}
	// 違うキーは 401 で返った（Issue #52 の疎通の確認。理由は ACCESS_TOKEN_TYPE_UNSUPPORTED）。公式はキーが違うと 400 で返すとしているため、
	// 失効したキーなどで 400 と理由（API_KEY_INVALID など）が返る場合にも備え、理由でも判定する
	if (
		errorReason.startsWith("API_KEY_") ||
		status === 401 ||
		status === 403 ||
		// モデル名が URL に入るのは生成だけ。状態の確認の 404 は、さっきアップロードしたファイルが見つからないだけで設定の誤りではない
		(stage === "generate" && status === 404)
	) {
		return "notConfigured";
	}
	// アップロードの 400 は、送ったバイト列は検証済み（routes/admin.ts）のため、ファイルのせいではなく送り方の不具合とみなして failed にする
	if (stage === "generate" && status === 400) {
		return "unreadable";
	}
	return "failed";
}

export function createGeminiClient({
	apiKey,
	model,
	fetch = (url, init) => globalThis.fetch(url, init),
	// UUID は小文字の英数字とダッシュの 36 文字で、Files API の ID の決まり（40 文字まで、先頭と末尾にダッシュを置かない）に収まる
	createFileId = () => crypto.randomUUID(),
	sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}: {
	apiKey: string;
	model: string;
	// テストで偽物を渡す
	fetch?: FetchFunction;
	// アップロードするファイルの ID。テストでは固定する
	createFileId?: () => string;
	// 状態を確かめ直す間の待ち。テストでは待たずに進める
	sleep?: (ms: number) => Promise<void>;
}): GeminiClient {
	function logAndBuildError(
		stage: RequestStage,
		kind: GeminiErrorKind,
		status: number,
		errorReason = "",
	): GeminiError {
		// ファイルの中身・答えの本文・API キー・エラーの本文はログに入れない（api.md「ログの形」）
		writeLog("error", "academicCalendarReadFailed", {
			stage: LOG_STAGE[stage],
			kind,
			status,
			errorReason,
		});
		return new GeminiError(kind, status);
	}

	// 時間切れを付けて送り、通信の失敗・時間切れ・エラーの応答を GeminiError にする
	async function send(
		stage: RequestStage,
		url: string,
		init: RequestInit,
	): Promise<Response> {
		let res: Response;
		try {
			res = await fetch(url, {
				...init,
				signal: AbortSignal.timeout(TIMEOUT_MS[stage]),
			});
		} catch {
			throw logAndBuildError(stage, "failed", 0);
		}
		if (!res.ok) {
			const errorReason = await readErrorReason(res);
			throw logAndBuildError(
				stage,
				classifyErrorStatus(stage, res.status, errorReason),
				res.status,
				errorReason,
			);
		}
		return res;
	}

	// ファイルは inline（base64 にして JSON に埋める）では送らず、Files API に送ってから読ませる。
	// Workers は無料プラン（CPU 時間 10ms）で、10MB を base64 にすると CPU 時間を超えるおそれがあるため。
	// Files API には受け取ったバイト列をそのまま送れる（https://aistudio.google.com/docs/files ）。
	// 名前はこちらで決めて送る。バイト列を送ったあとに応答を読めなくても、その名前で消せるようにするため
	// （開始の本文の name が受け付けられ、そのまま使われることは Issue #52 の疎通の確認で確かめた）
	async function startUpload(
		name: string,
		bytes: ArrayBuffer,
		mimeType: string,
	): Promise<string> {
		const start = await send("start", `${API_BASE}/upload/v1beta/files`, {
			method: "POST",
			headers: {
				"x-goog-api-key": apiKey,
				"X-Goog-Upload-Protocol": "resumable",
				"X-Goog-Upload-Command": "start",
				"X-Goog-Upload-Header-Content-Length": String(bytes.byteLength),
				"X-Goog-Upload-Header-Content-Type": mimeType,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				file: { name, display_name: "academic-calendar" },
			}),
		});
		await start.body?.cancel();
		const uploadUrl = start.headers.get("x-goog-upload-url");
		if (!uploadUrl) {
			throw logAndBuildError("start", "failed", start.status);
		}
		return uploadUrl;
	}

	async function uploadBytes(uploadUrl: string, bytes: ArrayBuffer) {
		const uploaded = await send("upload", uploadUrl, {
			method: "POST",
			headers: {
				"X-Goog-Upload-Offset": "0",
				"X-Goog-Upload-Command": "upload, finalize",
			},
			body: bytes,
		});
		const parsed = z
			.object({ file: uploadedFileSchema })
			.safeParse(await uploaded.json().catch(() => null));
		if (!parsed.success) {
			throw logAndBuildError("upload", "failed", uploaded.status);
		}
		return parsed.data.file;
	}

	// ACTIVE になる前に読ませると失敗するため、ACTIVE でなければ STATE_CHECK_INTERVAL_MS おきに確かめ直す
	async function waitUntilActive(name: string, uploadedState?: string) {
		let state = uploadedState;
		for (let checkCount = 0; state !== "ACTIVE"; checkCount++) {
			if (state === "FAILED") {
				throw logAndBuildError("state", "unreadable", 200);
			}
			if (checkCount >= STATE_CHECK_LIMIT) {
				throw logAndBuildError("state", "failed", 0);
			}
			await sleep(STATE_CHECK_INTERVAL_MS);
			const res = await send("state", `${API_BASE}/v1beta/${name}`, {
				method: "GET",
				headers: { "x-goog-api-key": apiKey },
			});
			state = fileStateSchema.safeParse(await res.json().catch(() => null)).data
				?.state;
		}
	}

	async function generate(
		fileUri: string,
		{
			mimeType,
			prompt,
			responseJsonSchema,
		}: { mimeType: string; prompt: string; responseJsonSchema: object },
	): Promise<unknown> {
		const res = await send(
			"generate",
			`${API_BASE}/v1beta/models/${encodeURIComponent(model)}:generateContent`,
			{
				method: "POST",
				headers: {
					"x-goog-api-key": apiKey,
					"Content-Type": "application/json",
				},
				// 送るのは指示文・ファイルの参照・答えの形だけ（利用者の情報など、リクエストごとに変わる値を入れない）
				body: JSON.stringify({
					contents: [
						{
							parts: [
								{ text: prompt },
								// 最も高い解像度で読ませる。既定の解像度では、細かい表の授業週の印を見落として授業のある金曜を候補に入れることがあった（Issue #52 の疎通の確認）。
								// generationConfig.mediaResolution は ULTRA_HIGH を受け付けないため、ファイルの部品に付ける
								{
									file_data: { mime_type: mimeType, file_uri: fileUri },
									media_resolution: { level: "MEDIA_RESOLUTION_ULTRA_HIGH" },
								},
							],
						},
					],
					generationConfig: {
						responseMimeType: "application/json",
						responseJsonSchema,
					},
				}),
			},
		);

		// 本文を受け取る途中の時間切れ・通信の失敗は、ファイルのせいではないため failed にする（JSON として読めない本文だけを unreadable にする）
		let body: string;
		try {
			body = await res.text();
		} catch {
			throw logAndBuildError("generate", "failed", 0);
		}
		const parsed = generateResponseSchema.safeParse(parseJsonOrNull(body));
		const candidate = parsed.data?.candidates?.[0];
		const text = (candidate?.content?.parts ?? [])
			.map((part) => part.text ?? "")
			.join("");
		// 止められた（blockReason）・途中で切れた（finishReason が STOP でない）・文字が無い答えは、ファイルを読めなかったとみなす
		if (
			!parsed.success ||
			parsed.data.promptFeedback?.blockReason !== undefined ||
			candidate?.finishReason !== "STOP" ||
			text === ""
		) {
			throw logAndBuildError("generate", "unreadable", res.status);
		}
		try {
			return JSON.parse(text);
		} catch {
			throw logAndBuildError("generate", "unreadable", res.status);
		}
	}

	// 消すのに失敗しても（エラーの応答・通信の失敗・時間切れ）読み取りの結果は返す。admin にはどうにもできず、
	// やり直すとアップロードが増えるだけのため。残ったファイルは Google 側で 48 時間後に消える。
	// バイト列の送信に失敗してファイルが作られていなかったときは 403 が返り、削除の失敗のログが出る（その前に送信の失敗のログも出ている）
	async function deleteFile(name: string) {
		try {
			const res = await fetch(`${API_BASE}/v1beta/${name}`, {
				method: "DELETE",
				headers: { "x-goog-api-key": apiKey },
				signal: AbortSignal.timeout(TIMEOUT_MS.delete),
			});
			await res.body?.cancel();
			if (!res.ok) {
				writeLog("error", "academicCalendarFileDeleteFailed", {
					status: res.status,
				});
			}
		} catch {
			writeLog("error", "academicCalendarFileDeleteFailed", { status: 0 });
		}
	}

	return {
		async generateJsonFromFile({
			bytes,
			mimeType,
			prompt,
			responseJsonSchema,
		}) {
			const name = `files/${createFileId()}`;
			const uploadUrl = await startUpload(name, bytes, mimeType);
			// 「読み込んだファイルはどこにも保存しない」（Issue #52）ため、成功しても失敗しても消す。
			// 無料枠では送った内容が Google の改善に使われうるため、残す時間を短くする。
			// バイト列を送ったあとは、エラーや時間切れでも Google 側でファイルが作られたかを確かめられないため、送信から消す対象にする
			try {
				const file = await uploadBytes(uploadUrl, bytes);
				await waitUntilActive(name, file.state);
				return await generate(file.uri, {
					mimeType,
					prompt,
					responseJsonSchema,
				});
			} finally {
				await deleteFile(name);
			}
		},
	};
}
