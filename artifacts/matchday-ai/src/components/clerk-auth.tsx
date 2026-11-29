import { useEffect, useRef, type ReactNode } from "react";
import { ClerkProvider, SignIn, SignUp, useClerk } from "@clerk/react";
import { publishableKeyFromHost } from "@clerk/react/internal";
import { useQueryClient } from "@tanstack/react-query";
import { useLocation } from "wouter";

const clerkPubKey = publishableKeyFromHost(
  window.location.hostname,
  import.meta.env.VITE_CLERK_PUBLISHABLE_KEY,
);
const clerkProxyUrl = import.meta.env.VITE_CLERK_PROXY_URL;
export const basePath = import.meta.env.BASE_URL.replace(/\/$/, "");

function stripBase(path: string): string {
  return basePath && path.startsWith(basePath)
    ? path.slice(basePath.length) || "/"
    : path;
}

if (!clerkPubKey) {
  throw new Error("Missing VITE_CLERK_PUBLISHABLE_KEY in .env file");
}

const clerkAppearance = {
  theme: "simple" as const,
  cssLayerName: "clerk",
  options: {
    logoPlacement: "inside" as const,
    logoLinkUrl: basePath || "/",
    logoImageUrl: `${window.location.origin}${basePath}/logo.svg`,
  },
  variables: {
    colorPrimary: "#d4f24a",
    colorForeground: "#eef5ef",
    colorMutedForeground: "#b4c2b8",
    colorDanger: "#ff9d91",
    colorBackground: "#132219",
    colorInput: "#0d1a12",
    colorInputForeground: "#eef5ef",
    colorNeutral: "#eef5ef",
    fontFamily: "Inter, sans-serif",
    borderRadius: "0.75rem",
  },
  elements: {
    rootBox: "w-full flex justify-center",
    cardBox: "bg-[#132219] rounded-2xl w-[440px] max-w-full overflow-hidden border border-[#2a4233]",
    card: "!shadow-none !border-0 !bg-transparent !rounded-none",
    footer: "!shadow-none !border-0 !bg-transparent !rounded-none",
    headerTitle: "text-[#eef5ef]",
    headerSubtitle: "text-[#b4c2b8]",
    socialButtonsBlockButtonText: "text-[#eef5ef]",
    formFieldLabel: "text-[#eef5ef]",
    footerActionLink: "text-[#d4f24a]",
    footerActionText: "text-[#b4c2b8]",
    dividerText: "text-[#b4c2b8]",
    identityPreviewEditButton: "text-[#d4f24a]",
    formFieldSuccessText: "text-[#d4f24a]",
    alertText: "text-[#ff9d91]",
    formButtonPrimary: "bg-[#d4f24a] text-[#0d1a12]",
    formFieldInput: "bg-[#0d1a12] text-[#eef5ef] border-[#2a4233]",
    logoImage: "h-12",
  },
};

function ClerkQueryClientCacheInvalidator() {
  const { addListener } = useClerk();
  const queryClient = useQueryClient();
  const prevUserIdRef = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    const unsubscribe = addListener(({ user }) => {
      const userId = user?.id ?? null;
      if (prevUserIdRef.current !== undefined && prevUserIdRef.current !== userId) {
        queryClient.clear();
      }
      prevUserIdRef.current = userId;
    });
    return unsubscribe;
  }, [addListener, queryClient]);
  return null;
}

export function StudioClerkProvider({ children }: { children: ReactNode }) {
  const [, setLocation] = useLocation();
  return <ClerkProvider
    publishableKey={clerkPubKey}
    proxyUrl={clerkProxyUrl}
    appearance={clerkAppearance}
    signInUrl={`${basePath}/sign-in`}
    signUpUrl={`${basePath}/sign-up`}
    signInFallbackRedirectUrl={`${basePath}/studio`}
    signUpFallbackRedirectUrl={`${basePath}/studio`}
    localization={{
      signIn: { start: { title: "Welcome back", subtitle: "Sign in to Star Player Studio" } },
      signUp: { start: { title: "Create your account", subtitle: "Make your next big-match moment" } },
    }}
    routerPush={(to) => setLocation(stripBase(to))}
    routerReplace={(to) => setLocation(stripBase(to), { replace: true })}
  >
    <ClerkQueryClientCacheInvalidator />
    {children}
  </ClerkProvider>;
}

export function SignInPage() {
  return <main className="shell flex min-h-[100dvh] items-center justify-center px-4">
    <SignIn routing="path" path={`${basePath}/sign-in`} signUpUrl={`${basePath}/sign-up`} />
  </main>;
}

export function SignUpPage() {
  return <main className="shell flex min-h-[100dvh] items-center justify-center px-4">
    <SignUp routing="path" path={`${basePath}/sign-up`} signInUrl={`${basePath}/sign-in`} />
  </main>;
}
