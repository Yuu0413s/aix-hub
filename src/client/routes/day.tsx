import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Link, useParams } from "react-router";
import { API_ERROR_CODES } from "../../shared/api-errors";
import { isDate, isMonth } from "../../shared/date";
import { buildEventCells, closingEventsOfSlot } from "../../shared/day-event";
import { Button } from "../components/button";
import { TEXT_LINK_CLASS } from "../components/class-names";
import { ConfirmDialog } from "../components/confirm-dialog";
import { DayEventForm } from "../components/day-event-form";
import {
	type DayEvent,
	type DayEventHandlers,
	DayEventItem,
} from "../components/day-event-item";
import {
	type DaySlot,
	DaySlotTable,
	type Reservation,
	reserverName,
} from "../components/day-slot-table";
import { GuestReservationDialog } from "../components/guest-reservation-dialog";
import { ReserveChoiceDialog } from "../components/reserve-choice-dialog";
import {
	actionErrorMessage,
	guestReservationErrorMessage,
	isGuestNameRejected,
} from "../lib/action-error";
import { ApiError, api, isClientError, readErrorCode } from "../lib/api";
import { dayEventErrorMessage } from "../lib/day-event-error";
import { dayQueryOptions } from "../lib/day-query";
import { formatDate } from "../lib/format-date";

// 確認ダイアログで何をしようとしているか。取消は、押したときの予約の id を持つ
// （ダイアログを開いている間に表が取り直されても、確かめた予約とは別の予約を消さないため）
type ConfirmAction =
	| { kind: "reserve"; slot: DaySlot }
	| { kind: "cancel"; slot: DaySlot; reservation: Reservation };

// どのダイアログを開いているか。choose は admin が自分の予約とゲストのどちらにするかを選ぶダイアログ、
// guest はゲストの名前を入れるダイアログ
type PendingAction =
	| ConfirmAction
	| { kind: "choose"; slot: DaySlot }
	| { kind: "guest"; slot: DaySlot };

// 送信するときの入力。ゲストの名前は入力のダイアログの中にあり、開いた時点の PendingAction には無いため分ける
// （PendingAction に名前を持たせると、入力のたびに状態を書き換えることになり、送った名前との対応が分かりにくくなる）
type ActionInput =
	| ConfirmAction
	| { kind: "guest"; slot: DaySlot; guestName: string };

// 開いている予定の入力欄。同時に開くのは1つだけ（全体連絡の入力欄と同じ）
type EventEditing = { kind: "new" } | { kind: "edit"; event: DayEvent } | null;

function isConfirmAction(
	action: PendingAction | null,
): action is ConfirmAction {
	return action?.kind === "reserve" || action?.kind === "cancel";
}

function confirmMessage(action: ConfirmAction) {
	const time = `${action.slot.startTime}〜${action.slot.endTime}`;
	// 取消は、admin が他人の予約を消すこともあるため、誰の予約かを出す（間違えて消さないように）
	return action.kind === "reserve"
		? `${time} を予約しますか？`
		: `${reserverName(action.reservation)} の ${time} の予約を取り消しますか？`;
}

// 理由が分かるエラーだけ文言を返す。それ以外（ログイン切れの 401・5xx・通信の失敗など）は null を返し、
// 共通の「読み込めませんでした＋再読み込み」を出す
function errorMessage(error: unknown) {
	switch (error instanceof ApiError ? error.code : null) {
		case API_ERROR_CODES.SEMINAR_DAY_NOT_FOUND:
			return "この日は開催日ではありません";
		case API_ERROR_CODES.VALIDATION_ERROR:
			return "日付が正しくありません";
		default:
			return null;
	}
}

function sendAction(action: ActionInput) {
	switch (action.kind) {
		case "reserve":
			return api.api.slots[":slotId"].reservations.$post({
				param: { slotId: action.slot.id },
			});
		case "guest":
			return api.api.slots[":slotId"]["guest-reservations"].$post({
				param: { slotId: action.slot.id },
				json: { guestName: action.guestName },
			});
		case "cancel":
			return api.api.reservations[":id"].$delete({
				param: { id: action.reservation.id },
			});
	}
}

export function DayPage() {
	// ルートの定義（/days/:date）で必ず入るが、型の上では undefined がありうるため空文字にする（API が 400 を返す）
	const { date = "" } = useParams();
	// 見ていた月のカレンダーに戻す。URL の先頭（年月）が月の形でなければ、今月（トップの既定）に戻す
	const month = date.slice(0, 7);

	// 日付ごとに別のキーで取る。前の日の結果を表示し続ける設定（placeholderData）は使わない（home.tsx と同じ理由）
	const dayQuery = useQuery(dayQueryOptions(date));
	const data = dayQuery.data;

	const queryClient = useQueryClient();
	const [pendingAction, setPendingAction] = useState<PendingAction | null>(
		null,
	);
	const actionMutation = useMutation({
		mutationFn: async (action: ActionInput) => {
			const res = await sendAction(action);
			if (!res.ok) {
				throw new ApiError(
					res.status,
					`送信できませんでした: ${res.status}`,
					await readErrorCode(res),
				);
			}
		},
		// 成功したら、表を取り直し終えてからダイアログを閉じる。先に閉じると、取り直すまでの間、
		// 古い表の「空き」が押せてしまうため（取り直している間は「送信中…」のまま）
		onSuccess: async () => {
			await refetchSlots();
			setPendingAction(null);
		},
		// 失敗したときも取り直す。枠が埋まっていたときに、空きのままの表を見せ続けないため。
		// 取り直し終えてから失敗の文言を出す（文言が出たときには、後ろの表が新しくなっている）
		onError: () => refetchSlots(),
	});

	// カレンダーの空き枠の数も変わるため、月の開催日（home.tsx の ["days", month]）も取り直す。
	// マイページの予約一覧（me.tsx の ["me", "reservations"]）も、次に開いたときに古い一覧を出さないよう取り直させる。
	// 取り直しに失敗しても invalidateQueries は失敗を投げない（表のほうにエラーが出る）
	function refetchSlots() {
		return Promise.all([
			queryClient.invalidateQueries({ queryKey: ["day", date] }),
			queryClient.invalidateQueries({ queryKey: ["days"] }),
			queryClient.invalidateQueries({ queryKey: ["me", "reservations"] }),
		]);
	}

	// 空き枠を押したとき。できる操作が1つならそのダイアログを、両方できれば（admin）選ぶダイアログを開く
	function openReserveDialog(slot: DaySlot) {
		if (slot.isReservable && slot.isGuestReservable) {
			openDialog({ kind: "choose", slot });
			return;
		}
		openDialog({ kind: slot.isGuestReservable ? "guest" : "reserve", slot });
	}

	function openDialog(action: PendingAction) {
		// 前のダイアログの失敗の文言を残さない
		actionMutation.reset();
		setPendingAction(action);
	}

	function closeDialog() {
		setPendingAction(null);
	}

	const [eventEditing, setEventEditing] = useState<EventEditing>(null);
	// 削除のダイアログで確かめている予定。押したときの予定を持つ
	// （ダイアログを開いている間に表が取り直されても、確かめた予定とは別の予定を消さないため。全体連絡の削除と同じ）
	const [pendingEventDelete, setPendingEventDelete] = useState<DayEvent | null>(
		null,
	);
	const deleteEventMutation = useMutation({
		mutationFn: async (event: DayEvent) => {
			const res = await api.api["day-events"][":id"].$delete({
				param: { id: event.id },
			});
			if (!res.ok) {
				throw new ApiError(
					res.status,
					`送信できませんでした: ${res.status}`,
					await readErrorCode(res),
				);
			}
		},
		// 表を取り直し終えてからダイアログを閉じる。先に閉じると、取り直すまでの間、消した予定の「削除」が押せてしまうため。
		// 閉じるのは、消した予定のダイアログだけにする（送信中にブラウザがダイアログを閉じたあと、別の予定のダイアログを開いていることがあるため。
		// 全体連絡の削除と同じ）
		onSuccess: async (_, deleted) => {
			await refetchDay();
			setPendingEventDelete((current) =>
				current?.id === deleted.id ? null : current,
			);
		},
		// 失敗したときも取り直す（別の画面で削除済みだったときに、古い表を見せ続けないため）
		onError: () => refetchDay(),
	});

	// 枠を閉じる予定を消すと閉じていた枠が空きに戻り、カレンダーの空き枠の数も変わるため、月の開催日も取り直す。
	// 削除では予約は消えないため、マイページの予約一覧は取り直さない
	function refetchDay() {
		return Promise.all([
			queryClient.invalidateQueries({ queryKey: ["day", date] }),
			queryClient.invalidateQueries({ queryKey: ["days"] }),
		]);
	}

	function openEventDeleteDialog(event: DayEvent) {
		// 前のダイアログの失敗の文言を残さない
		deleteEventMutation.reset();
		setPendingEventDelete(event);
	}

	// 表のセルと「枠の外の予定」の両方の予定に渡す
	const eventHandlers: DayEventHandlers = {
		isActionDisabled: eventEditing !== null,
		editingId: eventEditing?.kind === "edit" ? eventEditing.event.id : null,
		onEdit: (event) => setEventEditing({ kind: "edit", event }),
		onDelete: openEventDeleteDialog,
	};
	// 表のセルと「枠の外の予定」を1回の計算で振り分ける（別々に計算すると、渡す枠がずれたときに、どちらにも出ない予定ができるため）。
	// 表の行（枠）に重ならない予定は表には出ないため、表の上にまとめて出す（枠に無い時刻に入れた予定や、枠の時刻を変えたあと・枠の無い日の予定が、見えなくならないように）
	const { cells: eventCells, outsideEvents } = data
		? buildEventCells(data.slots, data.events)
		: { cells: [], outsideEvents: [] };
	// 枠ごとの閉じる予定。予約者のセルに「予約不可（予定のタイトル）」と出すために使う。
	// 予約のボタンを出すかは、これではなく API の isReservable / isGuestReservable で決める
	// （teacher はいつも isReservable が false のため、そこから「閉じた」を推測すると、すべての空き枠が閉じて見える）
	const closingEventsBySlot = data
		? data.slots.map((slot) => closingEventsOfSlot(slot, data.events))
		: [];

	// 表の画面なので、PC ではほかの画面より広げる（Issue #37）
	return (
		<main className="mx-auto max-w-3xl p-4">
			<Link
				to={isMonth(month) ? `/?month=${month}` : "/"}
				className={`text-sm ${TEXT_LINK_CLASS}`}
			>
				← カレンダーに戻る
			</Link>
			{/* 実在しない日付を formatDate に渡すと NaN月 になるため、そのまま出す */}
			<h1 className="mt-2 text-xl font-bold">
				{isDate(date) ? formatDate(date) : date}
			</h1>

			{dayQuery.isPending && (
				<p className="mt-4 text-sm text-fg-muted">読み込み中…</p>
			)}
			{dayQuery.isError && (
				<div role="alert" className="mt-4 text-sm text-danger">
					{errorMessage(dayQuery.error) ?? (
						<>
							枠を読み込めませんでした
							<button
								type="button"
								onClick={() => dayQuery.refetch()}
								className={`ml-2 ${TEXT_LINK_CLASS}`}
							>
								再読み込み
							</button>
						</>
					)}
				</div>
			)}

			{/* 再取得に失敗しても TanStack Query は前回の data を残すため、エラー中は表を出さない。
			    開催日が消えて 404 になったときに、古い表（予約者名つき）を今の状態として見せないため */}
			{data && !dayQuery.isError && (
				<>
					{/* 押せるかは API が返す isEventCreatable で決める（予約のボタンと同じく、画面で条件を書き直さない） */}
					{data.day.isEventCreatable && eventEditing === null && (
						<div className="mt-2 flex justify-end">
							<Button
								type="button"
								variant="secondary"
								size="sm"
								onClick={() => setEventEditing({ kind: "new" })}
							>
								予定を入れる
							</Button>
						</div>
					)}
					{data.day.status === "closed" && (
						<p
							role="status"
							className="mt-4 rounded bg-surface-muted p-3 text-sm"
						>
							休講日
							{data.day.closedReason
								? `：${data.day.closedReason}`
								: "（理由は登録されていません）"}
						</p>
					)}
				</>
			)}
			{/* 入力欄は、取り直しに失敗しても（エラー中も）出したままにする。外すと書きかけの入力が消えるため
			    （通信が切れると、保存も取り直しも続けて失敗する）。全体連絡の入力欄が一覧のエラー表示の外にあるのと同じ */}
			{data && eventEditing && (
				<div className="mt-4">
					<DayEventForm
						// 入力欄が開いている間は予定の「編集」を押せないため、ふだんは開いたまま別の予定に切り替わらない。
						// 念のため、予定が変わったら入力欄の中身を作り直す（前の予定の入力が残らないように）
						key={eventEditing.kind === "edit" ? eventEditing.event.id : "new"}
						date={date}
						event={eventEditing.kind === "edit" ? eventEditing.event : null}
						onDone={() => setEventEditing(null)}
						onCancel={() => setEventEditing(null)}
					/>
				</div>
			)}
			{data && !dayQuery.isError && (
				<>
					{outsideEvents.length > 0 && (
						<section className="mt-4">
							<h2 className="text-sm font-bold">枠の外の予定</h2>
							<div className="mt-2 divide-y divide-line border-y border-line">
								{outsideEvents.map((event) => (
									<DayEventItem
										key={event.id}
										event={event}
										{...eventHandlers}
									/>
								))}
							</div>
						</section>
					)}
					<div className="mt-4">
						{data.slots.length > 0 ? (
							<DaySlotTable
								slots={data.slots}
								eventCells={eventCells}
								closingEventsBySlot={closingEventsBySlot}
								eventHandlers={eventHandlers}
								isClosed={data.day.status === "closed"}
								onReserve={openReserveDialog}
								onCancel={(slot, reservation) =>
									openDialog({ kind: "cancel", slot, reservation })
								}
							/>
						) : (
							<p className="text-sm text-fg-muted">
								{data.day.status === "uncreated"
									? "まだ開催日になっていません。予定を入れると、開催日と時間割どおりの枠ができます。予定で閉じた枠のほかは、予約も受け付けます"
									: "この日の枠はありません"}
							</p>
						)}
					</div>
				</>
			)}

			{/* 開いているダイアログは1つだけにする（pendingAction の種類で出し分ける） */}
			<ReserveChoiceDialog
				slot={pendingAction?.kind === "choose" ? pendingAction.slot : null}
				onChooseSelf={(slot) => openDialog({ kind: "reserve", slot })}
				onChooseGuest={(slot) => openDialog({ kind: "guest", slot })}
				onClose={closeDialog}
			/>
			<GuestReservationDialog
				slot={pendingAction?.kind === "guest" ? pendingAction.slot : null}
				isPending={actionMutation.isPending}
				errorMessage={
					actionMutation.isError
						? guestReservationErrorMessage(actionMutation.error)
						: null
				}
				isResendable={
					!isClientError(actionMutation.error) ||
					isGuestNameRejected(actionMutation.error)
				}
				onSubmit={(guestName) => {
					if (pendingAction?.kind === "guest") {
						actionMutation.mutate({
							kind: "guest",
							slot: pendingAction.slot,
							guestName,
						});
					}
				}}
				onClose={closeDialog}
			/>
			<ConfirmDialog
				isOpen={isConfirmAction(pendingAction)}
				message={
					isConfirmAction(pendingAction) ? confirmMessage(pendingAction) : ""
				}
				isPending={actionMutation.isPending}
				errorMessage={
					actionMutation.isError
						? actionErrorMessage(actionMutation.error)
						: null
				}
				isResendable={!isClientError(actionMutation.error)}
				confirmVariant={pendingAction?.kind === "cancel" ? "danger" : "primary"}
				onConfirm={() => {
					if (isConfirmAction(pendingAction)) {
						actionMutation.mutate(pendingAction);
					}
				}}
				onClose={closeDialog}
			/>
			<ConfirmDialog
				isOpen={pendingEventDelete !== null}
				message={
					pendingEventDelete
						? `${pendingEventDelete.startTime}〜${pendingEventDelete.endTime} の予定「${pendingEventDelete.title}」を削除しますか？`
						: ""
				}
				isPending={deleteEventMutation.isPending}
				errorMessage={
					deleteEventMutation.isError
						? dayEventErrorMessage(deleteEventMutation.error)
						: null
				}
				isResendable={!isClientError(deleteEventMutation.error)}
				confirmVariant="danger"
				onConfirm={() => {
					if (pendingEventDelete) {
						deleteEventMutation.mutate(pendingEventDelete);
					}
				}}
				onClose={() => setPendingEventDelete(null)}
			/>
		</main>
	);
}
