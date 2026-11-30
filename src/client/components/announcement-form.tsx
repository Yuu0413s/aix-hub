import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import {
	ANNOUNCEMENT_BODY_MAX_LENGTH,
	announcementBodyLength,
	announcementInputProblem,
} from "../../shared/announcement";
import { API_ERROR_CODES } from "../../shared/api-errors";
import { tokyoDate } from "../../shared/date";
import { announcementErrorMessage } from "../lib/announcement-error";
import { ApiError, api, readErrorCode } from "../lib/api";
import { AnnouncementDatePicker } from "./announcement-date-picker";
import { Button } from "./button";
import { INPUT_CLASS } from "./class-names";

// 編集する連絡の、入力欄に入れる値
export type EditingAnnouncement = {
	id: string;
	date: string;
	body: string;
	displayFrom: string | null;
	displayUntil: string | null;
};

// 全体連絡を書く・編集する入力欄（トップの連絡欄の中で開く）
export function AnnouncementForm({
	announcement,
	onDone,
	onCancel,
}: {
	// 編集する連絡。新しく書くときは null
	announcement: EditingAnnouncement | null;
	// 保存して一覧を取り直したあとに呼ぶ
	onDone: () => void;
	onCancel: () => void;
}) {
	const today = tokyoDate(new Date());

	// 連絡の日付。新しく書くときは空から始め、利用者がカレンダーで選ぶ（見ていない日に連絡が付かないよう、勝手に選ばない）。
	// 編集中の連絡の元の日付は、過去や選べる範囲の外でも、選び直さずにそのまま保存できる。
	// それ以外で今日より前の日（入力中に日をまたいで過ぎた日）は、カレンダーで押せない日のため、選んでいないことにして選び直してもらう
	const [selectedDate, setSelectedDate] = useState(announcement?.date ?? "");
	const date =
		selectedDate === announcement?.date || selectedDate >= today
			? selectedDate
			: "";
	const [body, setBody] = useState(announcement?.body ?? "");
	// 日付の入力欄は空のとき "" を返すため、"" を「指定なし」として持ち、送るときに null にする
	const [displayFrom, setDisplayFrom] = useState(
		announcement?.displayFrom ?? "",
	);
	const [displayUntil, setDisplayUntil] = useState(
		announcement?.displayUntil ?? "",
	);

	const queryClient = useQueryClient();
	const saveMutation = useMutation({
		mutationFn: async () => {
			const json = {
				date,
				body,
				displayFrom: displayFrom === "" ? null : displayFrom,
				displayUntil: displayUntil === "" ? null : displayUntil,
			};
			const res = announcement
				? await api.api.announcements[":id"].$patch({
						param: { id: announcement.id },
						json,
					})
				: await api.api.announcements.$post({ json });
			if (!res.ok) {
				throw new ApiError(
					res.status,
					`送信できませんでした: ${res.status}`,
					await readErrorCode(res),
				);
			}
		},
		// 一覧を取り直し終えてから閉じる。先に閉じると、取り直すまでの間に古い内容が見えるため
		onSuccess: async () => {
			await queryClient.invalidateQueries({ queryKey: ["announcements"] });
			onDone();
		},
		onError: (error) => {
			// 連絡が消されたときは、一覧を新しくする
			const code = error instanceof ApiError ? error.code : null;
			if (code === API_ERROR_CODES.ANNOUNCEMENT_NOT_FOUND) {
				queryClient.invalidateQueries({ queryKey: ["announcements"] });
			}
		},
	});

	const problem = announcementInputProblem({
		date,
		body,
		displayFrom,
		displayUntil,
		today,
	});
	const isSaving = saveMutation.isPending;
	// 文字数を超えたら、送る前に止める理由と同じく赤で知らせる
	const isBodyTooLong =
		announcementBodyLength(body) > ANNOUNCEMENT_BODY_MAX_LENGTH;
	// 書き始める前（本文が空）から「本文を入力してください」と赤で出さないよう、本文が空の間は理由を出さない
	const visibleProblem = body.trim() === "" ? null : problem;

	// 入力欄を開いたまま日付が変わったことに、送るときに気づいたら、その日付を持つ（下の submit）
	const [changedToday, setChangedToday] = useState<string | null>(null);

	function submit(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		// 時間がたつだけでは描き直されないため、problem と選べる日付は、最後に描いた時点の今日で決まっている。
		// 日付が変わったまま送ると、表示される日が無い連絡を作れてしまう（API は空を補ったあとの期間を確かめない）ため、
		// 押した時点で日付が変わっていたら送らず、描き直して今日の日付で確かめ直してもらう
		const currentToday = tokyoDate(new Date());
		if (currentToday !== today) {
			setChangedToday(currentToday);
			return;
		}
		if (problem) {
			return;
		}
		saveMutation.mutate();
	}

	// label と入力欄を結ぶ id。入力欄は一度に1つしか開かない（announcement-section.tsx）ため、固定でよい
	const idPrefix = "announcement-form";

	return (
		<form
			onSubmit={submit}
			className="space-y-3 rounded border border-line p-3"
		>
			<div>
				<label htmlFor={`${idPrefix}-date`} className="block text-sm font-bold">
					日付（金曜）
				</label>
				<AnnouncementDatePicker
					id={`${idPrefix}-date`}
					value={date}
					today={today}
					onChange={setSelectedDate}
					disabled={isSaving}
				/>
			</div>

			<div>
				<label htmlFor={`${idPrefix}-body`} className="block text-sm font-bold">
					本文
				</label>
				<textarea
					id={`${idPrefix}-body`}
					value={body}
					onChange={(event) => setBody(event.target.value)}
					required
					disabled={isSaving}
					rows={4}
					// maxLength は UTF-16 単位で数え、絵文字を2文字分にしてしまうため使わず、下の文字数で知らせる（display-name-field.tsx と同じ）
					aria-describedby={`${idPrefix}-body-length`}
					className={`mt-1 w-full px-3 py-2 ${INPUT_CLASS}`}
				/>
				<p
					id={`${idPrefix}-body-length`}
					className={`text-right text-xs ${isBodyTooLong ? "text-danger" : "text-fg-muted"}`}
				>
					{announcementBodyLength(body)} / {ANNOUNCEMENT_BODY_MAX_LENGTH}
				</p>
			</div>

			<fieldset>
				<legend className="text-sm font-bold">表示期間（任意）</legend>
				<div className="mt-1 flex items-center gap-2 text-sm">
					<input
						type="date"
						aria-label="表示開始日"
						value={displayFrom}
						onChange={(event) => setDisplayFrom(event.target.value)}
						disabled={isSaving}
						className={`px-2 py-1 ${INPUT_CLASS}`}
					/>
					〜
					<input
						type="date"
						aria-label="表示終了日"
						value={displayUntil}
						onChange={(event) => setDisplayUntil(event.target.value)}
						disabled={isSaving}
						className={`px-2 py-1 ${INPUT_CLASS}`}
					/>
				</div>
				<p className="mt-1 text-xs text-fg-muted">
					開始日が空なら連絡の日付の7日前（それより後に書いたなら書いた日）から、終了日が空なら連絡の日付まで表示します
				</p>
			</fieldset>

			{changedToday !== null && (
				<p role="status" className="text-sm text-fg-muted">
					日付が変わったため、選べる日付と表示期間を確かめ直しました。内容を確かめて、もう一度押してください
				</p>
			)}
			{visibleProblem && (
				<p role="alert" className="text-sm text-danger">
					{visibleProblem}
				</p>
			)}
			{saveMutation.isError && (
				<p role="alert" className="text-sm text-danger">
					{announcementErrorMessage(saveMutation.error)}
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
					{isSaving ? "保存中…" : announcement ? "保存する" : "書き込む"}
				</Button>
			</div>
		</form>
	);
}
