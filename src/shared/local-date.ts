/** Calendar day where the person is, as YYYY-MM-DD. Names people read should match that day, and still sort. */
export function localDateStamp(now: Date): string {
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${now.getFullYear()}-${month}-${day}`;
}
