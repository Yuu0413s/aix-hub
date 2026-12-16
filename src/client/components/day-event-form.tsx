import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import {
	DAY_EVENT_MEMO_MAX_LENGTH,
	DAY_EVENT_TITLE_MAX_LENGTH,
	dayEventInputProblem,
	dayEventTimeOptions,
} from "../../shared/day-event";
import { countCharacters } from "../../shared/profile";
import { api, isClientError } from "../lib/api";
import {
	type ConflictReservation,
	dayEventErrorMessage,
	ReservationConflictError,
	readDayEventError,
} from "../lib/day-event-error";
import { Button } from "./button";
import { INPUT_CLASS } from "./class-names";
import { ConfirmDialog } from "./confirm-dialog";
import type { DayEvent } from "./day-event-item";
import { type DaySlot, reserverName } from "./day-slot-table";

// 確認ダイアログで確かめている、取り消される予約の一覧。
// isResent は「はい」で送り直した結果の一覧か（確認のあとに新しい予約が入ったと知らせるため）
type PendingConflict = {
	reservations: ConflictReservation[];
	isResent: boolean;
};

// 文字数の表示。サーバーと同じく、前後の空白を除いてから数える
function CharacterCount({
	id,
	value,
	maxLength,
}: {
	id: string;
	value: string;
	maxLength: number;
}) {
	const length = countCharacters(value.trim());
	return (
		<p
			id={id}
			className={`text-right text-xs ${length > maxLength ? "text-danger" : "text-fg-muted"}`}
		>
			{length} / {maxLength}
		</p>
	);
}

// 予定を入れる・編集する入力欄（日別の表の上に開く）。全体連絡の入力欄と同じく <dialog> には入れない（表の時刻を見ながら選べるように）
export function DayEventForm({
	date,
	slots,
	event,
	onDone,
	onCancel,
}: {
	date: string;
	// 開始・終了の選択肢を作る、その日の枠
	slots: DaySlot[];
	// 編集する予定。新しく入れるときは null
	event: DayEvent | null;
	// 保存して表を取り直したあとに呼ぶ
	onDone: () => void;
	onCancel: () => void;
}) {
	// 新しく入れるときは時刻を空から始め、利用者に選ばせる（見ていない時刻に予定が入らないよう、勝手に選ばない）
	const [startTime, setStartTime] = useState(event?.startTime ?? "");
	const [endTime, setEndTime] = useState(event?.endTime ?? "");
	const [title, setTitle] = useState(event?.title ?? "");
	const [memo, setMemo] = useState(event?.memo ?? "");
	// 新しく入れるときは初めから「閉じる」を選んでおく。予定を入れた時間帯は 1on1 を受けられないことが多く、
	// 予約があれば必ず確認ダイアログが出るため、知らずに予約を消すことはない（2026-12-15, Issue #60 で決定）
	const [isClosingSlots, setIsClosingSlots] = useState(
		event?.isClosingSlots ?? true,
	);
	const timeOptions = dayEventTimeOptions(slots, event);
	const [pendingConflict, setPendingConflict] =
		useState<PendingConflict | null>(null);

	const queryClient = useQueryClient();
	const saveMutation = useMutation({
		// cancelReservationIds は、確認ダイアログで取り消すと了承した予約。最初の保存では空で送り、
		// 閉じる時間帯に予約があればサーバーが 409 と一覧を返す（重なりの判定をサーバーだけに持たせ、確認した予約と消える予約をずらさないため）
		mutationFn: async (cancelReservationIds: string[]) => {
			// メモの空欄は "" のまま送り、API が null にする（shared/schemas.ts）
			const values = {
				startTime,
				endTime,
				title,
				memo,
				isClosingSlots,
				cancelReservationIds,
			};
			const res = event
				? await api.api["day-events"][":id"].$patch({
						param: { id: event.id },
						json: values,
					})
				: await api.api["day-events"].$post({ json: { date, ...values } });
			if (!res.ok) {
				throw await readDayEventError(res);
			}
		},
		// 表を取り直し終えてから閉じる。先に閉じると、取り直すまでの間に古い表が見えるため（day.tsx の予約と同じ）
		onSuccess: async () => {
			await refetchDay();
			onDone();
		},
		// 失敗したときも取り直す。休止された・予定が消された・予約が入ったときに、古い表を見せ続けないため。
		// 取り直し終えてから確認ダイアログを開く（開いたときには、後ろの表が新しくなっている）
		onError: async (error, cancelReservationIds) => {
			await refetchDay();
			if (!(error instanceof ReservationConflictError)) {
				return;
			}
			// 一覧が空になるのは、保存と理由の読み取りの間に予約が消えたとき（取消・ユーザーの削除・学年の更新。services/day-event.ts の閉じる予定の batch）と、
			// 応答の一覧の形が崩れていたとき（lib/day-event-error.ts の readDayEventError）。
			// 空のダイアログで了承を求めず、ダイアログを閉じて入力欄に保存し直しを案内する
			if (error.reservations.length === 0) {
				setPendingConflict(null);
				return;
			}
			setPendingConflict({
				reservations: error.reservations,
				isResent: cancelReservationIds.length > 0,
			});
		},
	});

	// 閉じる予定は空き枠の数を変え、了承すると予約も消えるため、その日の表に加えて、月の開催日（カレンダーの空き枠の数）と
	// マイページの予約一覧も取り直させる（day.tsx の予約のあとの取り直しと同じ）。
	// 閉じる予定のときだけ広げると、「閉じない」に変えたときなどに漏れるため、いつも広げる
	function refetchDay() {
		return Promise.all([
			queryClient.invalidateQueries({ queryKey: ["day", date] }),
			queryClient.invalidateQueries({ queryKey: ["days"] }),
			queryClient.invalidateQueries({ queryKey: ["me", "reservations"] }),
		]);
	}

	const saveError = saveMutation.isError ? saveMutation.error : null;
	const conflictError =
		saveError instanceof ReservationConflictError ? saveError : null;
	// 入力欄に出す失敗の文言。確認ダイアログを開いている間はダイアログに出す。
	// 一覧つきの 409 はダイアログを開いたため、閉じたあと（「いいえ」）も入力欄には出さない
	function formErrorMessage() {
		if (pendingConflict || saveError === null) {
			return null;
		}
		if (conflictError) {
			return conflictError.reservations.length === 0
				? "予約の状況が変わりました。もう一度保存してください"
				: null;
		}
		return dayEventErrorMessage(saveError);
	}
	// 確認ダイアログに出す失敗の文言。最初の 409 で開いたときは出さず、「はい」で送り直したあとの失敗だけを出す
	function dialogErrorMessage() {
		if (saveError === null || (conflictError && !pendingConflict?.isResent)) {
			return null;
		}
		return dayEventErrorMessage(saveError);
	}

	const problem = dayEventInputProblem({ startTime, endTime, title, memo });
	const isSaving = saveMutation.isPending;
	// 書き始める前（タイトルが空）から「開始時刻を選んでください」などを赤で出さないよう、タイトルが空の間は理由を出さない
	// （全体連絡の入力欄で、本文が空の間は出さないのと同じ）。送るボタンは理由がある間ずっと押せない
	const visibleProblem = title.trim() === "" ? null : problem;

	function submit(formEvent: FormEvent<HTMLFormElement>) {
		formEvent.preventDefault();
		if (problem) {
			return;
		}
		saveMutation.mutate([]);
	}

	const errorMessage = formErrorMessage();

	// label と入力欄を結ぶ id。入力欄は一度に1つしか開かない（day.tsx）ため、固定でよい
	const idPrefix = "day-event-form";

	return (
		<form
			onSubmit={submit}
			className="space-y-3 rounded border border-line p-3"
		>
			<fieldset>
				<legend className="text-sm font-bold">時間帯</legend>
				<div className="mt-1 flex flex-wrap items-center gap-2 text-sm">
					<select
						aria-label="開始時刻"
						value={startTime}
						onChange={(changeEvent) => setStartTime(changeEvent.target.value)}
						required
						disabled={isSaving}
						className={`px-2 py-1 tabular-nums ${INPUT_CLASS}`}
					>
						<option value="">開始</option>
						{timeOptions.startTimes.map((time) => (
							<option key={time} value={time}>
								{time}
							</option>
						))}
					</select>
					〜
					<select
						aria-label="終了時刻"
						value={endTime}
						onChange={(changeEvent) => setEndTime(changeEvent.target.value)}
						required
						disabled={isSaving}
						className={`px-2 py-1 tabular-nums ${INPUT_CLASS}`}
					>
						<option value="">終了</option>
						{timeOptions.endTimes.map((time) => (
							<option key={time} value={time}>
								{time}
							</option>
						))}
					</select>
				</div>
				<p className="mt-1 text-xs text-fg-muted">
					その日の枠の開始・終了の時刻から選びます
				</p>
			</fieldset>

			<div>
				<label
					htmlFor={`${idPrefix}-title`}
					className="block text-sm font-bold"
				>
					タイトル
				</label>
				<input
					id={`${idPrefix}-title`}
					type="text"
					value={title}
					onChange={(changeEvent) => setTitle(changeEvent.target.value)}
					required
					disabled={isSaving}
					// maxLength は UTF-16 単位で数え、絵文字を2文字分にしてしまうため使わず、下の文字数で知らせる（全体連絡と同じ）
					aria-describedby={`${idPrefix}-title-length`}
					className={`mt-1 w-full px-3 py-2 ${INPUT_CLASS}`}
				/>
				<CharacterCount
					id={`${idPrefix}-title-length`}
					value={title}
					maxLength={DAY_EVENT_TITLE_MAX_LENGTH}
				/>
			</div>

			<div>
				<label htmlFor={`${idPrefix}-memo`} className="block text-sm font-bold">
					メモ（任意）
				</label>
				<textarea
					id={`${idPrefix}-memo`}
					value={memo}
					onChange={(changeEvent) => setMemo(changeEvent.target.value)}
					disabled={isSaving}
					rows={3}
					aria-describedby={`${idPrefix}-memo-length`}
					className={`mt-1 w-full px-3 py-2 ${INPUT_CLASS}`}
				/>
				<CharacterCount
					id={`${idPrefix}-memo-length`}
					value={memo}
					maxLength={DAY_EVENT_MEMO_MAX_LENGTH}
				/>
			</div>

			<div>
				<label className="flex items-center gap-2 text-sm">
					<input
						type="checkbox"
						checked={isClosingSlots}
						onChange={(changeEvent) =>
							setIsClosingSlots(changeEvent.target.checked)
						}
						disabled={isSaving}
						aria-describedby={`${idPrefix}-closing-note`}
					/>
					この時間帯の枠を閉じる
				</label>
				<p
					id={`${idPrefix}-closing-note`}
					className="mt-1 text-xs text-fg-muted"
				>
					重なる枠を予約できなくします。予約がある枠は、保存の前に確認します
				</p>
			</div>

			{visibleProblem && (
				<p role="alert" className="text-sm text-danger">
					{visibleProblem}
				</p>
			)}
			{errorMessage && (
				<p role="alert" className="text-sm text-danger">
					{errorMessage}
				</p>
			)}

			<div className="flex justify-end gap-2">
				<Button
					type="button"
					variant="secondary"
					onClick={onCancel}
					disabled={isSaving}
				>
					やめる
				</Button>
				<Button
					type="submit"
					variant="primary"
					disabled={isSaving || problem !== null}
				>
					{isSaving ? "保存中…" : "保存する"}
				</Button>
			</div>

			{/* 予約の取消は元に戻せないため、「はい」を危険な操作の見た目にする（予約の取消の確認と同じ） */}
			<ConfirmDialog
				isOpen={pendingConflict !== null}
				message="次の予約が取り消されます。予定を保存しますか？"
				isPending={isSaving}
				errorMessage={dialogErrorMessage()}
				// 一覧が新しくなった 409 は、確かめ直して送り直せる。ほかの 4xx は送り直しても結果が変わらない
				isResendable={conflictError !== null || !isClientError(saveError)}
				confirmVariant="danger"
				onConfirm={() => {
					if (pendingConflict) {
						saveMutation.mutate(
							pendingConflict.reservations.map((reservation) => reservation.id),
						);
					}
				}}
				onClose={() => setPendingConflict(null)}
			>
				<ul className="mt-3 divide-y divide-line border-y border-line text-xs">
					{pendingConflict?.reservations.map((reservation) => (
						<li key={reservation.id} className="py-1 break-words">
							<span className="tabular-nums">
								{reservation.startTime}〜{reservation.endTime}
							</span>
							　{reserverName(reservation)}
						</li>
					))}
				</ul>
			</ConfirmDialog>
		</form>
	);
}
