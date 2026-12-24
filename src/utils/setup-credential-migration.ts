/** Initial setup may explicitly skip credential encryption with an empty password. */
export function validInitialCredentialPassword(password: string, confirmation: string): boolean {
    if (password === '') return confirmation === ''
    return [...password].length >= 12 && new TextEncoder().encode(password).byteLength <= 1024 && password === confirmation
}
export async function initializeFreshCredentials(
    password: string,
    confirmation: string,
    eligible: boolean,
    invoke: (command: string, args?: Record<string, unknown>) => Promise<unknown>,
    waitRunning: () => Promise<void>,
): Promise<void> {
    if (password === '' && confirmation === '') return
    if (!eligible || !validInitialCredentialPassword(password, confirmation)) throw new Error('Initial credential encryption is unavailable or password is invalid')
    const result = await invoke('credential_migrate', { options: { action: 'initialize-fresh', confirmed: true, recoveryPassword: password } })
    if (!result || typeof result !== 'object' || (result as { state?: unknown }).state !== 'enabled') throw new Error('Credential encryption was not confirmed')
    await waitRunning()
}

/** Once an explicit encryption attempt failed, empty fields are not consent to skip. */
export function canContinueInitialCredentials(password: string, confirmation: string, retryRequired: boolean): boolean {
    return validInitialCredentialPassword(password, confirmation) && (!retryRequired || password !== '')
}
