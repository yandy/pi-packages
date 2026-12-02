import { NOTIFY_REQUEST, type NotifyRequest } from "@yandy0725/pi-shared/notify-contract";

export type EmitEvent = (channel: string, data: unknown) => void;

export function announceApproval(emit: EmitEvent, title: string): void {
	const request: NotifyRequest = { title: "Approval required", body: title, urgency: "critical" };
	emit(NOTIFY_REQUEST, request);
}
