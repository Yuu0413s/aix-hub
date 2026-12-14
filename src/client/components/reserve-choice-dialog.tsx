import { useEffect, useRef } from "react";
import { Button } from "./button";
import type { DaySlot } from "./day-slot-table";

// 自分の予約もゲストの予約もできる人（admin）が空き枠を押したときに、どちらをするか選ぶダイアログ。
// セルの中にボタンを2つ並べると、幅 375px で予約者の列が狭くなるため、ダイアログで選ばせる。
// 選んだあとは、それぞれの確認・入力のダイアログに移る（ここでは送信しない）
export function ReserveChoiceDialog({
	slot,
	onReserve,
	onGuest,
	onClose,
}: {
	// 開いている枠。null なら閉じる
	slot: DaySlot | null;
	onReserve: (slot: DaySlot) => void;
	onGuest: (slot: DaySlot) => void;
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
			// close イベントは閉じたあとに遅れて届く。選んで次のダイアログに移ったときに、移った先の状態を消さないよう、
			// まだ開いているはずのとき（Esc で閉じたとき）だけ親に知らせる
			onClose={() => {
				if (isOpen) {
					onClose();
				}
			}}
			className="m-auto w-[min(90vw,24rem)] rounded border border-line bg-surface p-4 text-fg shadow-lg backdrop:bg-black/40"
		>
			{slot && (
				<>
					<p className="text-sm">
						{slot.startTime}〜{slot.endTime} の枠
					</p>
					{/* 2つは同じ重さの選択肢なので、どちらも塗らない。375px で3つのボタンが1行に入らないため縦に並べる */}
					<div className="mt-4 flex flex-col gap-2">
						<Button
							type="button"
							variant="secondary"
							onClick={() => onReserve(slot)}
						>
							自分で予約する
						</Button>
						<Button
							type="button"
							variant="secondary"
							onClick={() => onGuest(slot)}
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
