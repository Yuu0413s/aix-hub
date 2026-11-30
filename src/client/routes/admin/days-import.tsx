import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { InferResponseType } from "hono/client";
import { useState } from "react";
import { Link } from "react-router";
import {
	ACADEMIC_CALENDAR_MAX_BYTES,
	ACADEMIC_CALENDAR_MIME_TYPES,
	CLOSE_DAYS_MAX,
} from "../../../shared/academic-calendar";
import { API_ERROR_CODES } from "../../../shared/api-errors";
import { tokyoDate } from "../../../shared/date";
import { countCharacters } from "../../../shared/profile";
import { CLOSED_REASON_MAX_LENGTH } from "../../../shared/seminar-day";
import { PRINTABLE_SINGLE_LINE } from "../../../shared/text";
import { Button, ButtonLink } from "../../components/button";
import { INPUT_CLASS, TEXT_LINK_CLASS } from "../../components/class-names";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { ApiError, api, isClientError, readErrorCode } from "../../lib/api";
import { formatDateWithYear } from "../../lib/format-date";

// 読み込みの API（routes/admin.ts の POST /api/admin/days/import）が返す値
type ImportResult = InferResponseType<
	typeof api.api.admin.days.import.$post,
	200
>;
type Candidate = ImportResult["candidates"][number];

// 候補の1行の、画面で変えられる値。候補は DB にもブラウザにも保存せず、この画面の中だけに持つ（Issue #52）
type CandidateChoice = {
	isSelected: boolean;
	// すでに休止で理由が違う日に、どちらの理由を使うか。初めは今の理由（Issue #52）
	reasonSource: "current" | "calendar";
	// 学年暦の理由を直した値（初めは学年暦の理由そのまま）
	editedReason: string;
};

// 確定の API（POST /api/admin/days/close）に送る1日分
type CloseDay = { date: string; closedReason: string | null };

// 確定の失敗。今日より前の日で断られたときは、その日を dates に持つ（api.md「エラーレスポンスの形」）
class CloseError extends ApiError {
	readonly dates: string[];

	constructor(status: number, code: string | null, dates: string[]) {
		super(status, `送信できませんでした: ${status}`, code);
		this.dates = dates;
	}
}

// エラーレスポンスの code と、あれば dates を読む。readErrorCode（lib/api.ts）と同じく、型に頼らずに読む
async function readCloseError(res: Response) {
	let code: string | null = null;
	let dates: string[] = [];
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
				"dates" in body.error &&
				Array.isArray(body.error.dates) &&
				body.error.dates.every((date) => typeof date === "string")
			) {
				dates = body.error.dates;
			}
		}
	} catch {
		// JSON でない本文
	}
	return new CloseError(res.status, code, dates);
}

// ファイルを送る前に断る理由。API と同じ形式・大きさの条件にする（shared/academic-calendar.ts）。問題が無ければ null
function fileProblem(file: File) {
	if (
		!(ACADEMIC_CALENDAR_MIME_TYPES as readonly string[]).includes(file.type)
	) {
		return "PDF・JPEG・PNG のファイルを選んでください";
	}
	if (file.size > ACADEMIC_CALENDAR_MAX_BYTES) {
		return `${ACADEMIC_CALENDAR_MAX_BYTES / 1024 / 1024}MB までのファイルを選んでください`;
	}
	return null;
}

// 読み込みの失敗の文言（Issue #52 の表）
function importErrorMessage(error: unknown) {
	switch (error instanceof ApiError ? error.code : null) {
		case API_ERROR_CODES.UNAUTHORIZED:
			return "ログインの有効期限が切れました。ページを再読み込みして、ログインし直してください";
		case API_ERROR_CODES.FORBIDDEN:
			return "この操作を行う権限がありません";
		case API_ERROR_CODES.VALIDATION_ERROR:
			return `PDF・JPEG・PNG の、${ACADEMIC_CALENDAR_MAX_BYTES / 1024 / 1024}MB までのファイルを選んでください`;
		case API_ERROR_CODES.ACADEMIC_CALENDAR_NOT_CONFIGURED:
			return "学年暦の読み取りが設定されていません。管理者に連絡してください";
		case API_ERROR_CODES.ACADEMIC_CALENDAR_RATE_LIMITED:
			return "読み取りの回数の上限に達しました。時間をおいてやり直してください";
		case API_ERROR_CODES.ACADEMIC_CALENDAR_UNREADABLE:
			return "学年暦を読み取れませんでした。別のファイルで試してください";
		case API_ERROR_CODES.ACADEMIC_CALENDAR_FISCAL_YEAR_UNREADABLE:
			return "学年暦の年度を読み取れませんでした";
		case API_ERROR_CODES.ACADEMIC_CALENDAR_READ_FAILED:
			return "学年暦の読み取りに失敗しました。時間をおいてやり直してください";
	}
	return isClientError(error)
		? "読み込めませんでした。ページを再読み込みしてください"
		: "読み込めませんでした。時間をおいてもう一度お試しください";
}

// 確定の失敗の文言。4xx は送り直しても結果が変わらないため、ダイアログは「はい」を出さない（admin/days.tsx と同じ考え方）
function closeErrorMessage(error: unknown) {
	switch (error instanceof ApiError ? error.code : null) {
		case API_ERROR_CODES.UNAUTHORIZED:
			return "ログインの有効期限が切れました。ページを再読み込みして、ログインし直してください";
		case API_ERROR_CODES.FORBIDDEN:
			return "この操作を行う権限がありません";
		case API_ERROR_CODES.SEMINAR_DAY_PAST: {
			const dates = error instanceof CloseError ? error.dates : [];
			return `今日より前の日が含まれていたため、どの日も休止にしていません${
				dates.length > 0
					? `（${dates.map(formatDateWithYear).join("、")}）`
					: ""
			}。その日を外したので、確認してからもう一度確定してください`;
		}
		case API_ERROR_CODES.VALIDATION_ERROR:
			return `休止の理由を確認してください（${CLOSED_REASON_MAX_LENGTH}文字まで。見えない文字は使えません）`;
	}
	return isClientError(error)
		? "送信できませんでした。ページを再読み込みしてください"
		: "送信できませんでした。時間をおいてもう一度お試しください";
}

// 選べる候補か。すでに同じ理由で休止の日は、確定しても何も変わらないため選べない（Issue #52）。
// 今日より前の日は確定の API が断るため選べない（画面を開いたまま日付が変わったときや、確定で断られたとき）
function isSelectable(
	candidate: Candidate,
	today: string,
	pastDates: string[],
) {
	return (
		candidate.kind !== "closedSameReason" &&
		candidate.date >= today &&
		!pastDates.includes(candidate.date)
	);
}

// 学年暦の理由（直した値）を使う行か。使う行だけ、理由の入力欄を出して確かめる
function isEditedReasonUsed(candidate: Candidate, choice: CandidateChoice) {
	return (
		candidate.kind === "notClosed" ||
		(candidate.kind === "closedDifferentReason" &&
			choice.reasonSource === "calendar")
	);
}

// 直した理由の問題。問題が無ければ null。API と同じ条件（shared/schemas.ts の closedReason）
function reasonProblem(reason: string) {
	if (!PRINTABLE_SINGLE_LINE.test(reason)) {
		return "改行や見えない文字は使えません";
	}
	if (countCharacters(reason.trim()) > CLOSED_REASON_MAX_LENGTH) {
		return `${CLOSED_REASON_MAX_LENGTH}文字までにしてください`;
	}
	return null;
}

// 確定で送る理由。空欄は「理由なし」として null で送る（API は空文字を受け付けない。admin/days.tsx と同じ）
function closedReasonOf(candidate: Candidate, choice: CandidateChoice) {
	if (!isEditedReasonUsed(candidate, choice)) {
		return candidate.currentReason;
	}
	const trimmed = choice.editedReason.trim();
	return trimmed === "" ? null : trimmed;
}

function initialChoices(candidates: Candidate[]) {
	return new Map(
		candidates.map((candidate) => [
			candidate.date,
			{
				isSelected: candidate.kind !== "closedSameReason",
				reasonSource: "current",
				editedReason: candidate.reason,
			} satisfies CandidateChoice,
		]),
	);
}

// 確定の結果の文言
function closeResultMessage(result: {
	closedDayCount: number;
	reasonChangedDayCount: number;
	deletedReservationCount: number;
}) {
	return `休止にした日: ${result.closedDayCount}日、理由を変えた日: ${result.reasonChangedDayCount}日、削除した予約: ${result.deletedReservationCount}件`;
}

export function AdminDaysImportPage() {
	const today = tokyoDate(new Date());
	const [file, setFile] = useState<File | null>(null);
	const [fileError, setFileError] = useState<string | null>(null);
	// 読み込んだ結果と、候補ごとの選択。ページを再読み込みすると消え、読み込みからやり直す（Issue #52）
	const [imported, setImported] = useState<ImportResult | null>(null);
	const [choices, setChoices] = useState<Map<string, CandidateChoice>>(
		new Map(),
	);
	// 確定で「今日より前の日」として断られた日。選べなくする
	const [pastDates, setPastDates] = useState<string[]>([]);
	// 確認ダイアログで送ろうとしている日と、その日の予約の件数。押したときの値を持ち、
	// ダイアログを開いている間に選択が変わっても（確定で断られた日を外したときなど）、確かめた内容と文言を変えない
	const [pending, setPending] = useState<{
		days: CloseDay[];
		reservationCount: number;
	} | null>(null);
	const [resultMessage, setResultMessage] = useState<string | null>(null);

	const importMutation = useMutation({
		mutationFn: async (target: File) => {
			const res = await api.api.admin.days.import.$post({
				form: { file: target },
			});
			if (!res.ok) {
				throw new ApiError(
					res.status,
					`読み込めませんでした: ${res.status}`,
					await readErrorCode(res),
				);
			}
			return res.json();
		},
		onSuccess: (result) => {
			setImported(result);
			setChoices(initialChoices(result.candidates));
			setPastDates([]);
		},
	});

	const queryClient = useQueryClient();
	const closeMutation = useMutation({
		mutationFn: async (days: CloseDay[]) => {
			const res = await api.api.admin.days.close.$post({ json: { days } });
			if (!res.ok) {
				throw await readCloseError(res);
			}
			return res.json();
		},
		// 確定した候補は DB に反映されたため、候補の一覧を消して結果だけを出す（同じ候補を2回確定させないため）
		onSuccess: async (result) => {
			await refetchDays();
			setResultMessage(closeResultMessage(result));
			setImported(null);
			setChoices(new Map());
			setFile(null);
			setPending(null);
		},
		// 今日より前の日で断られたときは、その日を外して選べなくする（どの日を外せばよいか分かるように）
		onError: (error) => {
			if (
				error instanceof CloseError &&
				error.code === API_ERROR_CODES.SEMINAR_DAY_PAST
			) {
				setPastDates((previous) => [...previous, ...error.dates]);
			}
		},
	});

	// 休止で予約が消えるため、開催日の管理・カレンダー（["days"]）、日別の表（["day"]）、マイページの予約一覧も取り直させる
	// （admin/days.tsx と同じ。どの日が変わったかはまとめて扱うため、日別の表は日付を絞らない）
	function refetchDays() {
		return Promise.all([
			queryClient.invalidateQueries({ queryKey: ["days"] }),
			queryClient.invalidateQueries({ queryKey: ["day"] }),
			queryClient.invalidateQueries({ queryKey: ["me", "reservations"] }),
		]);
	}

	function selectFile(selected: File | null) {
		importMutation.reset();
		setResultMessage(null);
		setFile(null);
		setFileError(null);
		if (!selected) {
			return;
		}
		const problem = fileProblem(selected);
		if (problem) {
			setFileError(problem);
			return;
		}
		setFile(selected);
	}

	// 別のファイルを読み込み直す。今の候補は捨てる
	function startOver() {
		importMutation.reset();
		setImported(null);
		setChoices(new Map());
		setPastDates([]);
		setFile(null);
		setFileError(null);
	}

	function updateChoice(date: string, change: Partial<CandidateChoice>) {
		setChoices((previous) => {
			const current = previous.get(date);
			if (!current) {
				return previous;
			}
			return new Map(previous).set(date, { ...current, ...change });
		});
	}

	const candidates = imported?.candidates ?? [];
	// 確定で送る候補（選べて、選んでいるもの）
	const selectedCandidates = candidates.filter(
		(candidate) =>
			isSelectable(candidate, today, pastDates) &&
			choices.get(candidate.date)?.isSelected,
	);
	const hasReasonProblem = selectedCandidates.some((candidate) => {
		const choice = choices.get(candidate.date);
		return (
			choice !== undefined &&
			isEditedReasonUsed(candidate, choice) &&
			reasonProblem(choice.editedReason) !== null
		);
	});
	const isTooMany = selectedCandidates.length > CLOSE_DAYS_MAX;
	const selectedReservationCount = selectedCandidates.reduce(
		(sum, candidate) => sum + candidate.reservationCount,
		0,
	);

	function openDialog() {
		// 前のダイアログの失敗の文言を残さない
		closeMutation.reset();
		setPending({
			reservationCount: selectedReservationCount,
			days: selectedCandidates.flatMap((candidate) => {
				const choice = choices.get(candidate.date);
				return choice
					? [
							{
								date: candidate.date,
								closedReason: closedReasonOf(candidate, choice),
							},
						]
					: [];
			}),
		});
	}

	return (
		<section className="mt-4">
			<Link to="/admin/days" className={`text-sm ${TEXT_LINK_CLASS}`}>
				← 開催日の一覧に戻る
			</Link>
			<h2 className="mt-2 font-bold">学年暦から休止日を登録</h2>
			<p className="mt-2 text-xs text-fg-muted">
				学年暦のファイル（PDF・JPEG・PNG、
				{ACADEMIC_CALENDAR_MAX_BYTES / 1024 / 1024}
				MBまで）を読み込むと、授業の無い日に当たる今日以降の金曜を休止の候補として出します。読み込んだだけでは休止になりません。候補を確かめて確定すると休止になります。ファイルはどこにも保存しません
			</p>

			{resultMessage && (
				<div role="status" className="mt-2 text-sm text-success">
					{resultMessage}
				</div>
			)}

			{!imported && (
				<form
					className="mt-3"
					onSubmit={(event) => {
						event.preventDefault();
						if (file) {
							importMutation.mutate(file);
						}
					}}
				>
					<label className="block text-sm">
						学年暦のファイル
						<input
							type="file"
							accept={ACADEMIC_CALENDAR_MIME_TYPES.join(",")}
							onChange={(event) => selectFile(event.target.files?.[0] ?? null)}
							disabled={importMutation.isPending}
							className="mt-1 block w-full text-sm"
						/>
					</label>
					{fileError && (
						<p role="alert" className="mt-1 text-sm text-danger">
							{fileError}
						</p>
					)}
					<Button
						type="submit"
						variant="primary"
						className="mt-2"
						disabled={!file || importMutation.isPending}
					>
						{importMutation.isPending ? "読み取り中…" : "読み込む"}
					</Button>
					{importMutation.isPending && (
						<p className="mt-1 text-xs text-fg-muted">
							読み取りには1分ほどかかることがあります
						</p>
					)}
					{importMutation.isError && (
						<p role="alert" className="mt-2 text-sm text-danger">
							{importErrorMessage(importMutation.error)}
						</p>
					)}
				</form>
			)}

			{imported && (
				<div className="mt-3">
					<p className="text-sm">
						{imported.fiscalYear}年度の学年暦として読み取りました
					</p>
					<button
						type="button"
						onClick={startOver}
						className={`mt-1 text-sm ${TEXT_LINK_CLASS}`}
					>
						別のファイルを読み込む
					</button>

					{candidates.length === 0 ? (
						<p className="mt-2 text-sm text-fg-muted">
							休止の候補になる金曜は見つかりませんでした
						</p>
					) : (
						<>
							<p className="mt-2 text-xs text-fg-muted">
								休止にしない日は、チェックを外してください。読み落とした日は、開催日の一覧から1日ずつ休止にしてください
							</p>
							<ul className="mt-2 divide-y divide-line border-y border-line">
								{candidates.map((candidate) => {
									const choice = choices.get(candidate.date);
									if (!choice) {
										return null;
									}
									return (
										<CandidateRow
											key={candidate.date}
											candidate={candidate}
											choice={choice}
											isSelectable={isSelectable(candidate, today, pastDates)}
											isPast={
												candidate.date < today ||
												pastDates.includes(candidate.date)
											}
											onChange={(change) =>
												updateChoice(candidate.date, change)
											}
										/>
									);
								})}
							</ul>

							<p className="mt-2 text-sm">
								選んだ日: {selectedCandidates.length}日（予約:{" "}
								{selectedReservationCount}件）
							</p>
							{isTooMany && (
								<p role="alert" className="mt-1 text-sm text-danger">
									一度に確定できるのは{CLOSE_DAYS_MAX}日までです
								</p>
							)}
							{/* 休止にすると予約が消えるため、危険な操作の見た目にする（admin/days.tsx の「休講にする」と同じ） */}
							<Button
								type="button"
								variant="danger"
								className="mt-2"
								onClick={openDialog}
								disabled={
									selectedCandidates.length === 0 ||
									isTooMany ||
									hasReasonProblem
								}
							>
								選んだ日を休止にする
							</Button>
						</>
					)}
				</div>
			)}

			{resultMessage && !imported && (
				<ButtonLink to="/admin/days" variant="secondary" className="mt-3">
					開催日の一覧へ
				</ButtonLink>
			)}

			<ConfirmDialog
				isOpen={pending !== null}
				message={
					pending
						? `選んだ${pending.days.length}日を休止にしますか？休止にした日の予約は削除されます（予約: ${pending.reservationCount}件。開始時刻を過ぎた枠の予約は残ります）。すでに休止の日は理由だけを変えます`
						: ""
				}
				isPending={closeMutation.isPending}
				errorMessage={
					closeMutation.isError ? closeErrorMessage(closeMutation.error) : null
				}
				isResendable={!isClientError(closeMutation.error)}
				confirmVariant="danger"
				onConfirm={() => {
					if (pending) {
						closeMutation.mutate(pending.days);
					}
				}}
				onClose={() => setPending(null)}
			/>
		</section>
	);
}

// 候補の1行。日付・理由・予約の件数と、選ぶチェック・理由の入力欄を出す
function CandidateRow({
	candidate,
	choice,
	isSelectable,
	isPast,
	onChange,
}: {
	candidate: Candidate;
	choice: CandidateChoice;
	isSelectable: boolean;
	isPast: boolean;
	onChange: (change: Partial<CandidateChoice>) => void;
}) {
	const dateLabel = formatDateWithYear(candidate.date);
	const isChecked = isSelectable && choice.isSelected;
	const isEditing = isChecked && isEditedReasonUsed(candidate, choice);
	const problem = isEditing ? reasonProblem(choice.editedReason) : null;

	return (
		<li className="py-2 text-sm">
			<div className="flex items-start gap-2">
				<input
					type="checkbox"
					checked={isChecked}
					disabled={!isSelectable}
					onChange={(event) => onChange({ isSelected: event.target.checked })}
					aria-label={`${dateLabel} を休止にする`}
					className="mt-1 shrink-0"
				/>
				<div className="min-w-0 flex-1">
					<p className="font-bold">
						{dateLabel}
						{/* 件数は0件でも出す（Issue #52「候補ごとに日付・理由・予約の件数を出す」）。
						    確定すると消える予約があるときだけ、気づけるよう危険な色にする */}
						<span
							className={`ml-2 font-normal ${candidate.reservationCount > 0 ? "text-danger" : "text-fg-muted"}`}
						>
							予約 {candidate.reservationCount}件
						</span>
					</p>

					{isPast ? (
						<p className="text-fg-muted">
							今日より前の日のため、休止にできません
						</p>
					) : candidate.kind === "closedSameReason" ? (
						<p className="break-all text-fg-muted">
							休止済み：{candidate.reason}
						</p>
					) : candidate.kind === "closedDifferentReason" ? (
						<fieldset className="mt-1" disabled={!isChecked}>
							<legend className="text-xs text-fg-muted">
								すでに休止です。どちらの理由を使いますか？
							</legend>
							<label className="mt-1 flex items-start gap-1 break-all">
								<input
									type="radio"
									name={`reason-${candidate.date}`}
									checked={choice.reasonSource === "current"}
									onChange={() => onChange({ reasonSource: "current" })}
									className="mt-1 shrink-0"
								/>
								今の理由：{candidate.currentReason ?? "（理由なし）"}
							</label>
							<label className="mt-1 flex items-start gap-1 break-all">
								<input
									type="radio"
									name={`reason-${candidate.date}`}
									checked={choice.reasonSource === "calendar"}
									onChange={() => onChange({ reasonSource: "calendar" })}
									className="mt-1 shrink-0"
								/>
								学年暦の理由：{candidate.reason}
							</label>
						</fieldset>
					) : (
						!isChecked && (
							<p className="break-all text-fg-muted">{candidate.reason}</p>
						)
					)}

					{isEditing && (
						<label className="mt-1 block text-xs text-fg-muted">
							休止の理由（任意・{CLOSED_REASON_MAX_LENGTH}文字まで）
							<input
								type="text"
								value={choice.editedReason}
								onChange={(event) =>
									onChange({ editedReason: event.target.value })
								}
								aria-invalid={problem !== null}
								className={`mt-1 block w-full px-2 py-1 text-sm text-fg ${INPUT_CLASS}`}
							/>
							<span
								className={`mt-1 block text-right ${problem ? "text-danger" : ""}`}
							>
								{countCharacters(choice.editedReason.trim())}/
								{CLOSED_REASON_MAX_LENGTH}
							</span>
							{problem && (
								<span role="alert" className="block text-danger">
									{problem}
								</span>
							)}
						</label>
					)}
				</div>
			</div>
		</li>
	);
}
