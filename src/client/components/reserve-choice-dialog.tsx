import { useEffect, useRef } from "react";
import { Button } from "./button";
import { DIALOG_CLASS } from "./class-names";
import type { DaySlot } from "./day-slot-table";

// 自分の予約もゲストの予約もできる人（admin）が空き枠を押したときに、どちらをするか選ぶダイアログ。
// セルの中にボタンを2つ並べると、幅 375px で予約者の列が狭くなるため、ダイアログで選ばせる。
// 選んだあとは、それぞれの確認・入力のダイアログに移る（ここでは送信しない）
export function ReserveChoiceDialog({
	slot,
	onChooseSelf,
	onChooseGuest,
	onClose,
}: {
	// 開いている枠。null なら閉じる
	slot: DaySlot | null;
	// 「自分で予約する」を選んだとき
	onChooseSelf: (slot: DaySlot) => void;
	// 「ゲストを入れる」を選んだとき
	onChooseGuest: (slot: DaySlot) => void;
	onClose: () => void;
}) {
	const dialogRef = useRef<HTMLDialogElement>(null);
	const isOpen = slot !== null;

	// ConfirmDialog と同じく、モーダルにするため showModal() / close() で開け閉めする
	useEffect(() => {
		const dialog = dialogRef.current;
		if (!dialog) {
			return;
		}
		if (isOpen && !dialog.open) {
			dialog.showModal();
		}
		if (!isOpen && dialog.open) {
			dialog.close();
		}
	}, [isOpen]);

	return (
		<dialog
			ref={dialogRef}
			// 開いたときに、スクリーンリーダーが何のダイアログか（どの枠か）を読み上げるようにする
			aria-labelledby="reserveChoiceDialogTitle"
			// close イベントは、閉じたあとに遅れて届く。選ぶダイアログから次のダイアログに移ったときに、移った先の状態（親の pendingAction）を
			// 消さないよう、まだ開いているはずのとき（Esc などで利用者が閉じたとき）だけ親に知らせる。
			// ConfirmDialog と GuestReservationDialog は、閉じたあとに別のダイアログへ移ることが無いため、この確認をしていない
			onClose={() => {
				if (isOpen) {
					onClose();
				}
			}}
			className={DIALOG_CLASS}
		>
			{slot && (
				<>
					<p id="reserveChoiceDialogTitle" className="text-sm">
						{slot.startTime}〜{slot.endTime} の枠
					</p>
					{/* 2つは同じ重さの選択肢なので、どちらも塗らない。375px で3つのボタンが1行に入らないため縦に並べる */}
					<div className="mt-4 flex flex-col gap-2">
						<Button
							type="button"
							variant="secondary"
							onClick={() => onChooseSelf(slot)}
						>
							自分で予約する
						</Button>
						<Button
							type="button"
							variant="secondary"
							onClick={() => onChooseGuest(slot)}
						>
							ゲストを入れる
						</Button>
					</div>
					<div className="mt-4 flex justify-end">
						<Button type="button" variant="secondary" onClick={onClose}>
							閉じる
						</Button>
					</div>
				</>
			)}
		</dialog>
	);
}
