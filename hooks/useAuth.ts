"use client";

import { useEffect, useState } from "react";
import { useSession } from "next-auth/react";
import { isOwnerAdminEmail, isSuperAdminEmail } from "@/lib/authConstants";

export interface AuthUser {
  name: string | null | undefined;
  email: string | null | undefined;
  image: string | null | undefined;
  hubName: string | null;
  hubs?: string[];
  writableHubs?: string[];
  hubUser: string | null;
  isAuthorized: boolean;
  isSuperAdmin?: boolean;
  isOwnerAdmin?: boolean;
  isReadOnlyAdmin?: boolean;
}

export function useAuth() {
  const { data: session, status, update } = useSession();

  const user = session?.user as AuthUser | undefined;
  const hubs =
    Array.isArray(user?.hubs) && user.hubs.length > 0
      ? user.hubs
      : user?.hubName
        ? [user.hubName]
        : [];

  const switchHub = async (nextHub: string) => {
    const res = await fetch("/api/active-hub", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ hubName: nextHub }),
    });
    const json = await res.json().catch(() => null);
    if (!res.ok || !json?.activeHub) {
      throw new Error(json?.error || "Gagal mengganti Hub aktif");
    }
    invalidateProfileCache();
    await update({ activeHub: json.activeHub });
    window.location.reload();
  };

  const isOwnerAdmin = user?.isOwnerAdmin ?? isOwnerAdminEmail(user?.email);
  const isSuperAdmin = user?.isSuperAdmin ?? isSuperAdminEmail(user?.email);

  return {
    user: user ?? null,
    isLoading: status === "loading",
    isAuthenticated: status === "authenticated",
    isAuthorized: user?.isAuthorized ?? false,
    isSuperAdmin,
    isOwnerAdmin,
    isReadOnlyAdmin: user?.isReadOnlyAdmin ?? (isSuperAdmin && !isOwnerAdmin),
    hubName: user?.hubName ?? null,
    hubs,
    writableHubs:
      Array.isArray(user?.writableHubs)
        ? user.writableHubs
        : !isSuperAdmin
          ? hubs
          : [],
    hubUser: user?.hubUser ?? null,
    refreshSession: update,
    switchHub,
  };
}

export interface HubConsistencyStatus {
  isConsistent: boolean;
  isEligible?: boolean;
  borderDisabled?: boolean;
  reason: string;
  currentStreakDays: number;
  completedMonthLabel: string | null;
}

const DEFAULT_CONSISTENCY: HubConsistencyStatus = {
  isConsistent: false,
  isEligible: false,
  borderDisabled: false,
  reason: "",
  currentStreakDays: 0,
  completedMonthLabel: null,
};

interface ProfileApiResponse {
  profile?: {
    nama_user?: string;
    avatar_url?: string;
  };
  isAdmin?: boolean;
  isReadOnlyAdmin?: boolean;
  activeHub?: string;
  hubs?: string[];
  writableHubs?: string[];
  consistency?: Partial<HubConsistencyStatus>;
}

const PROFILE_CACHE_TTL_MS = 5 * 60_000;
let cachedProfile: {
  email: string;
  data: ProfileApiResponse;
  expiresAt: number;
} | null = null;
let inFlightProfileFetch: {
  email: string;
  promise: Promise<ProfileApiResponse | null>;
} | null = null;

function invalidateProfileCache() {
  cachedProfile = null;
  inFlightProfileFetch = null;
}

async function fetchProfileCached(
  email: string,
  hubName?: string | null
): Promise<ProfileApiResponse | null> {
  const key = `${email.trim().toLowerCase()}::${(hubName ?? "").trim().toLowerCase()}`;
  const now = Date.now();
  if (cachedProfile && cachedProfile.email === key && cachedProfile.expiresAt > now) {
    return cachedProfile.data;
  }
  if (inFlightProfileFetch && inFlightProfileFetch.email === key) {
    return inFlightProfileFetch.promise;
  }

  const promise = fetch("/api/profile", { cache: "no-store" })
    .then((res) => (res.ok ? (res.json() as Promise<ProfileApiResponse>) : null))
    .then((json) => {
      if (json?.profile) {
        cachedProfile = {
          email: key,
          data: json,
          expiresAt: Date.now() + PROFILE_CACHE_TTL_MS,
        };
      }
      return json;
    })
    .catch(() => null)
    .finally(() => {
      if (inFlightProfileFetch?.promise === promise) {
        inFlightProfileFetch = null;
      }
    });

  inFlightProfileFetch = { email: key, promise };
  return promise;
}

/**
 * Mengambil nama tampilan, avatar profil, hub aktif, konsistensi 1 bulan, & status admin live terbaru
 * (disinkronkan dengan /api/profile dan event "jtt08-profile-updated")
 * untuk dipakai konsisten di Navbar, Dashboard, & Halaman Profil.
 */
export function useUserProfileDisplay() {
  const auth = useAuth();
  const [customAvatar, setCustomAvatar] = useState<string>("");
  const [customName, setCustomName] = useState<string | null>(null);
  const [liveIsAdmin, setLiveIsAdmin] = useState<boolean | null>(null);
  const [liveIsReadOnlyAdmin, setLiveIsReadOnlyAdmin] = useState<boolean | null>(null);
  const [liveActiveHub, setLiveActiveHub] = useState<string | null>(null);
  const [liveHubs, setLiveHubs] = useState<string[] | null>(null);
  const [liveWritableHubs, setLiveWritableHubs] = useState<string[] | null>(null);
  const [consistency, setConsistency] = useState<HubConsistencyStatus>(DEFAULT_CONSISTENCY);

  useEffect(() => {
    setCustomAvatar("");
    setCustomName(null);
    setLiveIsAdmin(null);
    setLiveIsReadOnlyAdmin(null);
    setLiveActiveHub(null);
    setLiveHubs(null);
    setLiveWritableHubs(null);
    setConsistency(DEFAULT_CONSISTENCY);
    const userEmail = auth.user?.email;
    if (!userEmail) return;
    let active = true;
    fetchProfileCached(userEmail, auth.hubName).then((json) => {
      if (!active || !json?.profile) return;
      setCustomAvatar(json.profile.avatar_url || "");
      if (json.profile.nama_user) setCustomName(json.profile.nama_user);
      if (typeof json.isAdmin === "boolean") setLiveIsAdmin(json.isAdmin);
      if (typeof json.isReadOnlyAdmin === "boolean") {
        setLiveIsReadOnlyAdmin(json.isReadOnlyAdmin);
      }
      if (typeof json.activeHub === "string" && json.activeHub) {
        setLiveActiveHub(json.activeHub);
      }
      if (Array.isArray(json.hubs) && json.hubs.length > 0) {
        setLiveHubs(json.hubs);
      }
      if (Array.isArray(json.writableHubs)) {
        setLiveWritableHubs(json.writableHubs);
      }
      if (json.consistency && typeof json.consistency.isConsistent === "boolean") {
        setConsistency({
          isConsistent: json.consistency.isConsistent,
          isEligible: Boolean(
            json.consistency.isEligible ?? json.consistency.isConsistent
          ),
          borderDisabled: Boolean(json.consistency.borderDisabled),
          reason: json.consistency.reason || "",
          currentStreakDays: Number(json.consistency.currentStreakDays) || 0,
          completedMonthLabel: json.consistency.completedMonthLabel ?? null,
        });
      }
    });

    const onProfileUpdated = (ev: Event) => {
      const detail = (
        ev as CustomEvent<{
          nama_user?: string;
          avatar_url?: string;
          consistency_border_disabled?: boolean;
        }>
      ).detail;
      if (!detail) return;
      invalidateProfileCache();
      if (typeof detail.avatar_url === "string") setCustomAvatar(detail.avatar_url);
      if (typeof detail.nama_user === "string") setCustomName(detail.nama_user);
      if (typeof detail.consistency_border_disabled === "boolean") {
        const disabled = detail.consistency_border_disabled;
        setConsistency((prev) => ({
          ...prev,
          borderDisabled: disabled,
          isConsistent: Boolean(prev.isEligible) && !disabled,
        }));
      }
    };
    window.addEventListener("jtt08-profile-updated", onProfileUpdated);
    return () => {
      active = false;
      window.removeEventListener("jtt08-profile-updated", onProfileUpdated);
    };
  }, [auth.user?.email, auth.hubName]);

  const displayName = customName || auth.hubUser || auth.user?.name || "";
  const avatarSrc = customAvatar || auth.user?.image || "";

  return {
    ...auth,
    hubName: liveActiveHub ?? auth.hubName,
    hubs: liveHubs ?? auth.hubs,
    writableHubs: liveWritableHubs ?? auth.writableHubs,
    isSuperAdmin: liveIsAdmin ?? auth.isSuperAdmin,
    isReadOnlyAdmin: liveIsReadOnlyAdmin ?? auth.isReadOnlyAdmin,
    consistency,
    displayName,
    avatarSrc,
  };
}
