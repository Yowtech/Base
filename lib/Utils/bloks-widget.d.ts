import { proto } from '../../WAProto/index.js';

export const BLOKS_WIDGET_MAX_PAYLOAD_BYTES: number;

export type BloksWidgetInput =
    | string
    | Record<string, unknown>
    | { uuid?: string; data: string | Record<string, unknown>; type?: string; fallback?: string }
    | { build: () => unknown };

export interface BuildBloksWidgetOptions {
    uuid?: string;
    type?: string;
    fallback?: string;
}

export function buildBloksWidget(input: BloksWidgetInput, options?: BuildBloksWidgetOptions): proto.Message.InteractiveMessage.IBloksWidget;
declare const _default: { buildBloksWidget: typeof buildBloksWidget; BLOKS_WIDGET_MAX_PAYLOAD_BYTES: number };
export default _default;
