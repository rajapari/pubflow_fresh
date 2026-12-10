/** For a page whose main query the API refused: say so, don't show an empty list. */
export const isForbidden = (error: unknown): boolean =>
  (error as { data?: { code?: string } } | null | undefined)?.data?.code === 'FORBIDDEN'

export function NoAccess() {
  return (
    <div className="p-8">
      <p className="text-red-600">No access</p>
      <p className="mt-1 text-sm text-gray-500">Your role doesn&apos;t include this page.</p>
    </div>
  )
}
