import { useEffect, useRef, useState } from "react";
import { countCharacters, GUEST_NAME_MAX_LENGTH } from "../../shared/profile";
import { Button } from "./button";
import { DIALOG_CLASS, INPUT_CLASS } from "./class-names";
import type { DaySlot } from "./day-slot-table";

// サーバー（guestReservationInputSchema）と同じく、前後の空白を除いてから数える
function guestNameLength(value: string) {
	return countCharacters(value.trim());
}

// teacher / admin が、ログインできないゲストの名前を入れて空き枠に入れるダイアログ。
// 見た目と開け閉め・送信中の止め方は ConfirmDialog にそろえる
export function GuestReservationDialog({
	slot,
	isPending,
	errorMessage,
	isResendable,
	onSubmit,
	onClose,
}: {
	// 開いている枠。null なら閉じる
	slot: DaySlot | null;
	isPending: boolean;
	// 送信に失敗したときの文言。null なら出さない
	errorMessage: string | null;
	// 失敗したあとに、もう一度送れるか。送り直しても結果が変わらない失敗（枠が埋まったなど）では false にする
	isResendable: boolean;
	onSubmit: (guestName: string) => void;
	onClose: () => void;
}) {
	const dialogRef = useRef<HTMLDialogElement>(null);
	const [guestName, setGuestName] = useState("");
	const isOpen = slot !== null;

	// ConfirmDialog と同じく、モーダルにするため showModal() / close() で開け閉めする。
	// 開くたびに名前を空にする（前の枠で入れかけた名前を、別の枠に送らないため）
	useEffect(() => {
		const dialog = dialogRef.current;
		if (!dialog) {
			return;
		}
		if (isOpen && !dialog.open) {
			setGuestName("");
			dialog.showModal();
		}
		if (!isOpen && dialog.open) {
			dialog.close();
		}
	}, [isOpen]);

	const length = guestNameLength(guestName);
	const isTooLong = length > GUEST_NAME_MAX_LENGTH;
	// 「入れる」を出すか（失敗していない、または送り直せる失敗）。閉じるボタンの文言もこれで決める（ConfirmDialog の isConfirmable と同じ）
	const isSubmitButtonShown = errorMessage === null || isResendable;
	// 「入れる」を押せるか。名前が空や上限超えなら押せない
	const isSubmittable = isSubmitButtonShown && length > 0 && !isTooLong;

	return (
		<dialog
			ref={dialogRef}
			// 開いたときに、スクリーンリーダーが何のダイアログか（どの枠か）を読み上げるようにする
			aria-labelledby="guestReservationDialogTitle"
			// Esc で閉じたときも、親の状態（どの枠のダイアログか）を消す（ConfirmDialog と同じ）
			onClose={onClose}
			// 送信中に閉じさせない理由は ConfirmDialog と同じ（結果が出る前に消えると、入ったのか分からなくなる）
			onKeyDown={(event) => {
				if (isPending && event.key === "Escape") {
					event.preventDefault();
				}
			}}
			onCancel={(event) => {
				if (isPending) {
					event.preventDefault();
				}
			}}
			className={DIALOG_CLASS}
		>
			{slot && (
				<form
					onSubmit={(event) => {
						event.preventDefault();
						if (isSubmittable && !isPending) {
							onSubmit(guestName);
						}
					}}
				>
					<p id="guestReservationDialogTitle" className="text-sm">
						{slot.startTime}〜{slot.endTime} にゲストを入れます
					</p>
					<label htmlFor="guestName" className="mt-3 block text-sm font-bold">
						ゲストの名前
					</label>
					<input
						id="guestName"
						type="text"
						value={guestName}
						onChange={(event) => setGuestName(event.target.value)}
						required
						// 送信中に名前を変えると、送った名前と画面の名前が食い違うため止める
						disabled={isPending}
						// maxLength は絵文字を2文字分に数えるため使わず、下の文字数で知らせる（DisplayNameField と同じ）
						aria-describedby="guestNameLength"
						className={`mt-1 w-full px-3 py-2 ${INPUT_CLASS}`}
					/>
					<p
						id="guestNameLength"
						className={`mt-1 text-right text-xs ${isTooLong ? "text-danger" : "text-fg-muted"}`}
					>
						{length} / {GUEST_NAME_MAX_LENGTH}
					</p>
					{errorMessage && (
						<p role="alert" className="mt-3 text-sm text-danger">
							{errorMessage}
						</p>
					)}
					<div className="mt-4 flex justify-end gap-2">
						<Button
							type="button"
							variant="secondary"
							onClick={onClose}
							disabled={isPending}
						>
							{isSubmitButtonShown ? "いいえ" : "閉じる"}
						</Button>
						{isSubmitButtonShown && (
							<Button
								type="submit"
								variant="primary"
								disabled={isPending || !isSubmittable}
							>
								{isPending ? "送信中…" : "入れる"}
							</Button>
						)}
					</div>
				</form>
			)}
		</dialog>
	);
}
