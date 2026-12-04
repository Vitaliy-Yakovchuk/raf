const taskId = /[0-9]+(?:\.[0-9]+)*(?:[a-zа-яєіїґ][a-zа-яєіїґ0-9]*)?|[A-Z](?:\.[0-9]+)+/u;

export const taskIdPattern = new RegExp(String.raw`^(?:${taskId.source})$`, 'u');
export const numberedTaskPattern = new RegExp(String.raw`^(${taskId.source})\s+(.+)$`, 'su');
