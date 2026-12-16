import type { InferResponseType } from "hono/client";
import type { api } from "../lib/api";
import { Button } from "./button";

// 予定1件の形は、GET /api/days/:date の成功時のレスポンスの型から作る（DaySlot と同じ理由）
export type DayEvent = InferResponseType<
	(typeof api.api.days)[":date"]["$get"],
	200
>["events"][number];

export type DayEventHandlers = {
	// 入力欄（新規・編集）が開いている間は、ほかの予定の「編集」「削除」を押させない。
	// 押せると、書きかけの入力が確認なしに入れ替わって消えるため（全体連絡の一覧と同じ）
	isActionDisabled: boolean;
	// 編集中の予定の id。その予定には、ボタンの代わりに「編集中」と出す
	editingId: string | null;
	onEdit: (event: DayEvent) => void;
	onDelete: (event: DayEvent) => void;
};

// 予定1件の表示。日別の表の「予定」のセルと、表の上の「枠の外の予定」で同じ見た目にする
export function DayEventItem({
	event,
	isActionDisabled,
	editingId,
	onEdit,
	onDelete,
}: { event: DayEvent } & DayEventHandlers) {
	const time = `${event.startTime}〜${event.endTime}`;
	return (
		<div className="py-1">
			{/* 閉じる予定は、セルの背景の色だけでなく文字でも示す（色だけだと読み上げで伝わらないため） */}
			<p className="text-xs">
				<span className="tabular-nums">{time}</span>
				{event.isClosingSlots && "・枠を閉じる"}
			</p>
			<p className="text-sm font-bold break-words">{event.title}</p>
			{/* 改行をそのまま見せる。メモは React が文字として出すため、HTML として解釈されない */}
			{event.memo !== null && (
				<p className="text-xs whitespace-pre-wrap break-words">{event.memo}</p>
			)}
			{/* 押せるかは API が返す isEditable / isDeletable で決める（役割では決めない）。
			    役割が student に変わった作成者にも、自分の予定のボタンが出る */}
			{editingId === event.id ? (
				<p className="mt-1 text-xs font-bold">編集中</p>
			) : (
				(event.isEditable || event.isDeletable) && (
					<div className="mt-1 flex flex-wrap gap-1">
						{event.isEditable && (
							<Button
								type="button"
								variant="secondary"
								size="sm"
								onClick={() => onEdit(event)}
								disabled={isActionDisabled}
								aria-label={`${time} の予定「${event.title}」を編集する`}
							>
								編集
							</Button>
						)}
						{event.isDeletable && (
							<Button
								type="button"
								variant="danger"
								size="sm"
								onClick={() => onDelete(event)}
								disabled={isActionDisabled}
								aria-label={`${time} の予定「${event.title}」を削除する`}
							>
								削除
							</Button>
						)}
					</div>
				)
			)}
		</div>
	);
}
