import { API_ERROR_CODES } from "../../shared/api-errors";
import { GRADES, type Grade } from "../../shared/grade";
import { ApiError, isClientError } from "./api";

// 日別の表の予定の作成・編集・削除の失敗の文言。入力欄と削除の確認ダイアログで、同じ失敗に同じ文言を出すため、ここにまとめる。
// announcement-error.ts と同じく、4xx では送り直しを促さず、送り直しを促すのは通信の失敗・5xx のときだけにする
export function dayEventErrorMessage(error: unknown) {
	switch (error instanceof ApiError ? error.code : null) {
		case API_ERROR_CODES.UNAUTHORIZED:
			return "ログインの有効期限が切れました。ページを再読み込みして、ログインし直してください";
		case API_ERROR_CODES.VALIDATION_ERROR:
			return "入力内容を確認してください";
		case API_ERROR_CODES.FORBIDDEN:
			return "この操作を行う権限がありません";
		case API_ERROR_CODES.SEMINAR_DAY_PAST:
			return "過去の日の予定は変更できません";
		case API_ERROR_CODES.SEMINAR_DAY_CLOSED:
			return "休講日の予定は変更できません";
		case API_ERROR_CODES.SEMINAR_DAY_NOT_FOUND:
			return "この日は開催日ではありません";
		case API_ERROR_CODES.DAY_EVENT_NOT_FOUND:
			return "この予定はすでに削除されています";
		case API_ERROR_CODES.DAY_EVENT_RESERVATION_STARTED:
			return "開始時刻を過ぎた予約や実施済みの予約がある枠は閉じられません";
		// 確認ダイアログで「はい」を押して送り直したときに、確認のあとに入った予約があったとき（1回目の 409 では確認ダイアログを開く）
		case API_ERROR_CODES.DAY_EVENT_RESERVATION_CONFLICT:
			return "確認のあとに新しい予約が入りました。もう一度確かめてください";
	}
	return isClientError(error)
		? "送信できませんでした。ページを再読み込みしてください"
		: "送信できませんでした。時間をおいてもう一度お試しください";
}

// 枠を閉じる予定の時間帯にある、取り消すと了承していない予約（409 DAY_EVENT_RESERVATION_CONFLICT の error.reservations の要素）。
// API の 409 の本文は RPC の型に出ないため、画面側でも同じ形を定義する（services/day-event.ts の ConflictReservation）
export type ConflictReservation = {
	id: string;
	startTime: string;
	endTime: string;
	guestName: string | null;
	displayName: string | null;
	grade: Grade | null;
};

// 確認の 409 の失敗。取り消される予約の一覧を持ち、確認ダイアログに出す
export class ReservationConflictError extends ApiError {
	readonly reservations: ConflictReservation[];

	constructor(status: number, reservations: ConflictReservation[]) {
		super(
			status,
			`送信できませんでした: ${status}`,
			API_ERROR_CODES.DAY_EVENT_RESERVATION_CONFLICT,
		);
		this.reservations = reservations;
	}
}

function isStringOrNull(value: unknown): value is string | null {
	return value === null || typeof value === "string";
}

function isConflictReservation(value: unknown): value is ConflictReservation {
	return (
		typeof value === "object" &&
		value !== null &&
		"id" in value &&
		typeof value.id === "string" &&
		"startTime" in value &&
		typeof value.startTime === "string" &&
		"endTime" in value &&
		typeof value.endTime === "string" &&
		"guestName" in value &&
		isStringOrNull(value.guestName) &&
		"displayName" in value &&
		isStringOrNull(value.displayName) &&
		"grade" in value &&
		(value.grade === null ||
			(GRADES as readonly unknown[]).includes(value.grade))
	);
}

// 予定の作成・編集の失敗のレスポンスを読む。確認の 409 なら予約の一覧つきの ReservationConflictError、それ以外は ApiError を返す。
// readErrorCode（lib/api.ts）と同じく、型に頼らずに読む（routes/admin/days-import.tsx の readCloseError と同じ読み方）。
// 一覧の形が崩れていたら空の一覧にする（呼び出し側は、空なら確認ダイアログを開かずに保存し直しを案内する）
export async function readDayEventError(res: Response): Promise<ApiError> {
	let code: string | null = null;
	let reservations: ConflictReservation[] = [];
	try {
		const body: unknown = await res.json();
		if (
			typeof body === "object" &&
			body !== null &&
			"error" in body &&
			typeof body.error === "object" &&
			body.error !== null
		) {
			if ("code" in body.error && typeof body.error.code === "string") {
				code = body.error.code;
			}
			if (
				"reservations" in body.error &&
				Array.isArray(body.error.reservations) &&
				body.error.reservations.every(isConflictReservation)
			) {
				reservations = body.error.reservations;
			}
		}
	} catch {
		// JSON でない本文
	}
	if (code === API_ERROR_CODES.DAY_EVENT_RESERVATION_CONFLICT) {
		return new ReservationConflictError(res.status, reservations);
	}
	return new ApiError(res.status, `送信できませんでした: ${res.status}`, code);
}
