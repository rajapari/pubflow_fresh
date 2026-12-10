import { MarketingPage } from '@/components/MarketingPage'

export default function CookiesPage() {
  return (
    <MarketingPage
      title="Cookie Policy"
      subtitle="PubFlow uses a minimal set of cookies and browser storage — only what the application needs to work. Last updated: July 2026."
      sections={[
        {
          title: 'Strictly Necessary',
          content:
            'pubflow_session and pubflow_refresh — your session, set after sign-in and required for every signed-in request. They expire automatically, are removed on logout, and cannot be read by scripts on the page. pubflow_login — used for a few minutes while you sign in. Keycloak, our identity provider, sets its own session cookies on the auth domain to keep single sign-on working. Without these, you cannot stay signed in.',
        },
        {
          title: 'Local Storage',
          content:
            'PubFlow does not keep your session or sign-in details in browser local storage.',
        },
        {
          title: 'What We Don’t Use',
          content:
            'PubFlow sets no advertising cookies, no cross-site trackers, and no third-party analytics cookies on the marketing or application pages. Embedded editing sessions run against our own document server and do not introduce third-party tracking.',
        },
        {
          title: 'Managing Cookies',
          content:
            'You can clear cookies and site data from your browser settings at any time — doing so signs you out of PubFlow. Because we only use strictly necessary storage, there is no consent banner and nothing further to opt out of.',
        },
      ]}
    />
  )
}
