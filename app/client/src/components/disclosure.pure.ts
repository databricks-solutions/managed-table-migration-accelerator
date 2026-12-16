/** `opened` means ever opened, including a disclosure that started open. */
export function shouldMount(lazy: boolean, opened: boolean): boolean {
  return !lazy || opened;
}
