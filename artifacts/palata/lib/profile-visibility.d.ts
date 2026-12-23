export const credentialKeys: readonly ["docs","degree","honors"];
export function profileIssue(value?: string, fullName?: string): string;
export function hasContact(text:string, profile?:boolean): boolean;
export function visibleCredentials(answers:unknown): Partial<Record<typeof credentialKeys[number],string>> | undefined;
