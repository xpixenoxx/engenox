// web/src/app/(auth)/signup/page.tsx
// Routes /signup cleanly into the 5-field Onboarding flow (via /login if unauthenticated).

import { redirect } from 'next/navigation';

export default function SignupPage() {
  redirect('/onboarding');
}
