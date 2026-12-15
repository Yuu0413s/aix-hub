import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import {
	DAY_EVENT_MEMO_MAX_LENGTH,
	DAY_EVENT_TITLE_MAX_LENGTH,
	dayEventInputProblem,
	dayEventTimeOptions,
} from "../../shared/day-event";
import { countCharacters } from "../../shared/profile";
import { ApiError, api, readErrorCode } from "../lib/api";
import { dayEventErrorMessage } from "../lib/day-event-error";
import { Button } from "./button";
import { INPUT_CLASS } from "./class-names";
import type { DayEvent } from "./day-event-item";
import type { DaySlot } from "./day-slot-table";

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
	const timeOptions = dayEventTimeOptions(slots, event);

	const queryClient = useQueryClient();
	const saveMutation = useMutation({
		mutationFn: async () => {
			// メモの空欄は "" のまま送り、API が null にする（shared/schemas.ts）
			const values = { startTime, endTime, title, memo };
			const res = event
				? await api.api["day-events"][":id"].$patch({
						param: { id: event.id },
						json: values,
					})
				: await api.api["day-events"].$post({ json: { date, ...values } });
			if (!res.ok) {
				throw new ApiError(
					res.status,
					`送信できませんでした: ${res.status}`,
					await readErrorCode(res),
				);
			}
		},
		// 表を取り直し終えてから閉じる。先に閉じると、取り直すまでの間に古い表が見えるため（day.tsx の予約と同じ）
		onSuccess: async () => {
			await refetchDay();
			onDone();
		},
		// 失敗したときも取り直す。休止された・予定が消されたときに、古い表を見せ続けないため
		onError: () => refetchDay(),
	});

	function refetchDay() {
		return queryClient.invalidateQueries({ queryKey: ["day", date] });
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
		saveMutation.mutate();
	}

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

			{visibleProblem && (
				<p role="alert" className="text-sm text-danger">
					{visibleProblem}
				</p>
			)}
			{saveMutation.isError && (
				<p role="alert" className="text-sm text-danger">
					{dayEventErrorMessage(saveMutation.error)}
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
		</form>
	);
}
