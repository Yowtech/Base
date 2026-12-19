import type { BloksWidgetInput, BuildBloksWidgetOptions } from './bloks-widget.js';

export interface InteractiveButton {
    text?: string;
    buttonText?: string;
    icon?: string;
    id?: string;
    url?: string;
    copy?: string;
    call?: string;
    sections?: unknown[];
    name?: string;
    paramsJson?: string;
    buttonParamsJson?: string;
}

export interface InteractiveCard {
    image?: unknown;
    video?: unknown;
    product?: unknown;
    text?: string;
    caption?: string;
    footer?: string;
    title?: string;
    subtitle?: string;
    thumbnail?: unknown;
    nativeFlow?: InteractiveButton[];
    buttons?: InteractiveButton[];
    [key: string]: unknown;
}

export class InteractiveBuilder {
    constructor();
    body(text: string): this;
    text(text: string): this;
    footer(text: string): this;
    button(button: InteractiveButton): this;
    buttons(buttons: InteractiveButton[]): this;
    quickReply(id: string, text: string): this;
    urlButton(text: string, url: string): this;
    copyButton(text: string, copy: string): this;
    callButton(text: string, call: string): this;
    card(card: InteractiveCard): this;
    carousel(cards: InteractiveCard[]): this;
    bloks(input: BloksWidgetInput, options?: BuildBloksWidgetOptions): this;
    widget(input: BloksWidgetInput, options?: BuildBloksWidgetOptions): this;
    aiRich(content: Record<string, unknown>): this;
    rich(content: Record<string, unknown>): this;
    mentions(jids: string[]): this;
    build(): Record<string, unknown>;
    toContent(): Record<string, unknown>;
    static buttons(body: string | undefined, buttons: InteractiveButton[], footer?: string): InteractiveBuilder;
    static carousel(cards: InteractiveCard[], body?: string, footer?: string): InteractiveBuilder;
    static aiRich(content: Record<string, unknown>): InteractiveBuilder;
}
export default InteractiveBuilder;
