// API のエラーレスポンスの code の一覧。フロントはこの値を見て表示を分ける（api.md「エラーレスポンスの形」）
export const API_ERROR_CODES = {
	// ステータスから決まるもの（error-handler.ts が HTTPException・想定外のエラーに付ける。api.md「HTTPException」）
	BAD_REQUEST: "BAD_REQUEST",
	UNAUTHORIZED: "UNAUTHORIZED",
	FORBIDDEN: "FORBIDDEN",
	NOT_FOUND: "NOT_FOUND",
	CONFLICT: "CONFLICT",
	HTTP_ERROR: "HTTP_ERROR",
	INTERNAL_SERVER_ERROR: "INTERNAL_SERVER_ERROR",
	// API が理由を区別して返すもの
	PROFILE_REQUIRED: "PROFILE_REQUIRED",
	VALIDATION_ERROR: "VALIDATION_ERROR",
	PROFILE_ALREADY_REGISTERED: "PROFILE_ALREADY_REGISTERED",
	PROFILE_NOT_REGISTERED: "PROFILE_NOT_REGISTERED",
	SEMINAR_DAY_NOT_FOUND: "SEMINAR_DAY_NOT_FOUND",
	SLOT_NOT_FOUND: "SLOT_NOT_FOUND",
	SLOT_TAKEN: "SLOT_TAKEN",
	// 発表以外の枠・休止日の枠・開始時刻を過ぎた枠・枠を閉じる予定と重なる枠
	SLOT_NOT_RESERVABLE: "SLOT_NOT_RESERVABLE",
	RESERVATION_NOT_FOUND: "RESERVATION_NOT_FOUND",
	// 本人の予約でも、開始時刻を過ぎたもの・done のもの（admin は取り消せる）
	RESERVATION_NOT_CANCELABLE: "RESERVATION_NOT_CANCELABLE",
	ANNOUNCEMENT_NOT_FOUND: "ANNOUNCEMENT_NOT_FOUND",
	CONFERENCE_NOT_FOUND: "CONFERENCE_NOT_FOUND",
	// 同じ学会名の学会がすでにある（登録・編集できない）
	CONFERENCE_TITLE_TAKEN: "CONFERENCE_TITLE_TAKEN",
	// 登録・編集で選んだシリーズが無い
	CONFERENCE_SERIES_NOT_FOUND: "CONFERENCE_SERIES_NOT_FOUND",
	// 同じ名前のシリーズがすでにある（作れない）
	CONFERENCE_SERIES_NAME_TAKEN: "CONFERENCE_SERIES_NAME_TAKEN",
	// 同じ学会にすでに参加している（2回目の参加の表明はできない。状態を変えるときは PATCH を使う）
	CONFERENCE_ALREADY_PARTICIPATING: "CONFERENCE_ALREADY_PARTICIPATING",
	// 参加の行が無い、または URL の学会の参加者でない（すでに取り消されたときなど）
	CONFERENCE_PARTICIPANT_NOT_FOUND: "CONFERENCE_PARTICIPANT_NOT_FOUND",
	// 今日より前の開催日（休止・再開できない。日別の表の予定も入れられない・編集できない）。まとめての休止では、該当する日を error.dates で返す
	SEMINAR_DAY_PAST: "SEMINAR_DAY_PAST",
	// 日別の表の予定を入れられる範囲（shared/day-event.ts の DAY_EVENT_CREATABLE_MONTH_COUNT）より先の日
	SEMINAR_DAY_TOO_FAR: "SEMINAR_DAY_TOO_FAR",
	// 日別の表の予定が無い（すでに削除されたときなど）
	DAY_EVENT_NOT_FOUND: "DAY_EVENT_NOT_FOUND",
	// 枠を閉じる予定の時間帯に、取り消すと了承していない開始前の予約がある（予定を保存しない）。予約の一覧を error.reservations で返す
	DAY_EVENT_RESERVATION_CONFLICT: "DAY_EVENT_RESERVATION_CONFLICT",
	// 枠を閉じる予定の時間帯に、開始時刻を過ぎた予約か実施済み（done）の予約がある（了承していても予定を保存しない）
	DAY_EVENT_RESERVATION_STARTED: "DAY_EVENT_RESERVATION_STARTED",
	// 学年暦の読み取り（Gemini）の API キーが無い、またはキー・モデル名が違う（admin には直せない）
	ACADEMIC_CALENDAR_NOT_CONFIGURED: "ACADEMIC_CALENDAR_NOT_CONFIGURED",
	// Gemini の回数の上限に達した
	ACADEMIC_CALENDAR_RATE_LIMITED: "ACADEMIC_CALENDAR_RATE_LIMITED",
	// 学年暦を読めなかった・答えの形が崩れていた（同じファイルを送り直しても変わらない）
	ACADEMIC_CALENDAR_UNREADABLE: "ACADEMIC_CALENDAR_UNREADABLE",
	// 学年暦の年度を読めなかった
	ACADEMIC_CALENDAR_FISCAL_YEAR_UNREADABLE:
		"ACADEMIC_CALENDAR_FISCAL_YEAR_UNREADABLE",
	// Gemini の混雑・時間切れ・通信の失敗（時間をおけば通る）
	ACADEMIC_CALENDAR_READ_FAILED: "ACADEMIC_CALENDAR_READ_FAILED",
	// 開始時刻を過ぎた枠（編集できない）
	SLOT_STARTED: "SLOT_STARTED",
	// 同じ日のほかの枠と開始時刻が同じ（編集できない）
	SLOT_START_TIME_TAKEN: "SLOT_START_TIME_TAKEN",
	// 画面で見ていた変更前の値が、今の枠と違う（ほかの管理者の変更や、応答が届かなかった自分の送信の反映など。編集できない）
	SLOT_CHANGED: "SLOT_CHANGED",
	USER_NOT_FOUND: "USER_NOT_FOUND",
	// 変更すると在籍中の admin が0人になる（役割を変更できない）
	LAST_ADMIN: "LAST_ADMIN",
	// 学年の無い人を、学年を送らずに student にしようとした（学生は学年を必ず持つ）
	GRADE_REQUIRED: "GRADE_REQUIRED",
	// 4月（日本時間）以外は学年更新を実行できない
	GRADE_PROMOTION_NOT_OPEN: "GRADE_PROMOTION_NOT_OPEN",
	// その年度の学年更新は実行済み（2回実行すると全員の学年が2つ上がるため）
	GRADE_PROMOTION_ALREADY_EXECUTED: "GRADE_PROMOTION_ALREADY_EXECUTED",
	// 進路を選ぶ人（B4・MIDS_B4・M2）の進路が抜けている
	GRADE_PROMOTION_PATH_REQUIRED: "GRADE_PROMOTION_PATH_REQUIRED",
} as const;

// 理由に付く情報（失敗した対象など）。code と message を上書きできない型にし、どの返し方にも code と message が必ず入るようにする
type ErrorExtra = Record<string, unknown> & { code?: never; message?: never };

// extra は error の中に広げる（api.md「エラーレスポンスの形」）
export function errorBody<
	Code extends string,
	Extra extends ErrorExtra = Record<never, never>,
>(code: Code, message: string, extra?: Extra) {
	return { error: { code, message, ...extra } };
}
