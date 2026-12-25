import { useEffect, useState } from "react";
import { Keyboard, Link2, LoaderCircle, Plus, Rss } from "lucide-react";
import type { AddKind, ManualNodeInput } from "../types";
import type { MeshActions } from "../hooks/useMesh";
import { Sheet } from "../components/Sheet";
import { Segmented } from "../components/Controls";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const KIND_COPY: Record<AddKind, string> = {
  link: "Paste a VLESS link from your relay. Nothing leaves this device until you connect.",
  subscription: "Paste your subscription URL. Importing replaces the relays from this same subscription — manual relays stay put.",
  manual: "Type the relay details yourself. Host and SNI default to the address if you leave them blank.",
};

interface ManualFields {
  name: string;
  address: string;
  port: string;
  uuid: string;
  path: string;
  host: string;
  sni: string;
}

const emptyManual: ManualFields = {
  name: "",
  address: "",
  port: "443",
  uuid: "",
  path: "/mesh",
  host: "",
  sni: "",
};

function cleanHost(value: string): string {
  return value
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/.*$/, "")
    .toLowerCase();
}

export function AddRelaySheet({
  open,
  initialKind,
  onClose,
  actions,
}: {
  open: boolean;
  initialKind: AddKind;
  onClose: () => void;
  actions: MeshActions;
}) {
  const [kind, setKind] = useState<AddKind>(initialKind);
  const [linkValue, setLinkValue] = useState("");
  const [subUrl, setSubUrl] = useState("");
  const [manual, setManual] = useState<ManualFields>(emptyManual);
  const [error, setError] = useState<string | null>(null);

  const submitting = actions.isPending("addNodes");

  useEffect(() => {
    if (open) {
      setKind(initialKind);
      setError(null);
    }
  }, [open, initialKind]);

  const setManualField = (key: keyof ManualFields) => (e: React.ChangeEvent<HTMLInputElement>) => {
    setManual((prev) => ({ ...prev, [key]: e.target.value }));
    setError(null);
  };

  const resetFields = () => {
    setLinkValue("");
    setSubUrl("");
    setManual(emptyManual);
    setError(null);
  };

  const validateLink = (): boolean => {
    const value = linkValue.trim();
    if (!value) {
      setError("Paste a vless:// link first.");
      return false;
    }
    if (!value.toLowerCase().startsWith("vless://")) {
      setError("That should start with vless:// — copy the full link and try again.");
      return false;
    }
    try {
      const url = new URL(value);
      if (!url.username || !url.hostname) {
        setError("This link is missing its UUID or server address.");
        return false;
      }
    } catch {
      setError("Could not read that link. Check the address and port, then paste the full vless:// link again.");
      return false;
    }
    return true;
  };

  const validateSubscription = (): boolean => {
    const value = subUrl.trim();
    if (!value) {
      setError("Paste your subscription URL first.");
      return false;
    }
    try {
      const url = new URL(value);
      if (url.protocol !== "https:" && url.protocol !== "http:") {
        setError("Subscriptions need an http:// or https:// URL.");
        return false;
      }
    } catch {
      setError("That does not look like a valid URL yet.");
      return false;
    }
    return true;
  };

  const buildManual = (): ManualNodeInput | null => {
    const name = manual.name.trim();
    const address = cleanHost(manual.address);
    const uuid = manual.uuid.trim();
    const portRaw = manual.port.trim();
    const port = portRaw === "" ? 443 : Number(portRaw);
    let path = manual.path.trim() || "/mesh";
    if (!path.startsWith("/")) path = `/${path}`;

    if (!name) { setError("Give the relay a name, like “Frankfurt Edge”."); return null; }
    if (!address || !/^[a-z0-9.-]+$/i.test(address) || !address.includes(".")) {
      setError("Enter a valid server address, for example mesh.example.workers.dev.");
      return null;
    }
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      setError("Port must be a whole number between 1 and 65535.");
      return null;
    }
    if (!UUID_RE.test(uuid)) {
      setError("Enter a valid UUID (8-4-4-4-12 hex digits).");
      return null;
    }
    const host = cleanHost(manual.host);
    const sni = cleanHost(manual.sni);
    return {
      name,
      address,
      port,
      uuid,
      path,
      ...(host ? { host } : {}),
      ...(sni ? { sni } : {}),
    };
  };

  const handleSubmit = async () => {
    if (submitting) return;
    setError(null);
    let ok = false;

    if (kind === "link") {
      if (!validateLink()) return;
      ok = await actions.addNodes({ kind: "link", value: linkValue.trim() });
      if (ok) actions.pushToast("Relay added", "success");
    } else if (kind === "subscription") {
      if (!validateSubscription()) return;
      ok = await actions.addNodes({ kind: "subscription", value: subUrl.trim() });
      if (ok) actions.pushToast("Subscription imported", "success");
    } else {
      const input = buildManual();
      if (!input) return;
      ok = await actions.addNodes({ kind: "manual", manual: input });
      if (ok) actions.pushToast("Relay added", "success");
    }

    if (ok) {
      resetFields();
      onClose();
    }
  };

  return (
    <Sheet
      open={open}
      title="Add relay"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn btn-glass" onClick={onClose} disabled={submitting}>
            Cancel
          </button>
          <button
            type="submit"
            form="add-relay-form"
            className="btn btn-primary"
            style={{ flex: 1 }}
            disabled={submitting}
            aria-label="Add relay"
          >
            {submitting ? (
              <LoaderCircle className="spin" size={18} aria-hidden="true" />
            ) : (
              <Plus size={18} strokeWidth={2.6} aria-hidden="true" />
            )}
            {submitting ? "Adding…" : kind === "subscription" ? "Import subscription" : "Add relay"}
          </button>
        </>
      }
    >
      <form
        id="add-relay-form"
        onSubmit={(e) => {
          e.preventDefault();
          void handleSubmit();
        }}
      >
        <Segmented<AddKind>
          ariaLabel="How to add a relay"
          value={kind}
          onChange={(next) => {
            setKind(next);
            setError(null);
          }}
          options={[
            { value: "link", label: (<><Link2 size={15} aria-hidden="true" /> Link</>) },
            { value: "subscription", label: (<><Rss size={15} aria-hidden="true" /> Subscription</>) },
            { value: "manual", label: (<><Keyboard size={15} aria-hidden="true" /> Manual</>) },
          ]}
        />

        <p className="sheet-intro" style={{ marginTop: 16 }}>{KIND_COPY[kind]}</p>

        {kind === "link" ? (
          <div className="field">
            <label className="field-label" htmlFor="add-link">VLESS link</label>
            <textarea
              id="add-link"
              className="textarea textarea-mono"
              placeholder="vless://…"
              value={linkValue}
              onChange={(e) => { setLinkValue(e.target.value); setError(null); }}
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
              rows={3}
            />
            <p className="field-hint">WebSocket + TLS links only — that is what Mesh relays speak.</p>
          </div>
        ) : null}

        {kind === "subscription" ? (
          <div className="field">
            <label className="field-label" htmlFor="add-sub">Subscription URL</label>
            <input
              id="add-sub"
              className="input input-mono"
              type="url"
              placeholder="https://your-worker.example.workers.dev/sub?token=…"
              value={subUrl}
              onChange={(e) => { setSubUrl(e.target.value); setError(null); }}
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
            />
            <p className="field-hint">We keep the URL on this device only, and never write it to logs.</p>
          </div>
        ) : null}

        {kind === "manual" ? (
          <>
            <div className="field">
              <label className="field-label" htmlFor="manual-name">Name</label>
              <input
                id="manual-name"
                className="input"
                type="text"
                placeholder="Frankfurt Edge"
                value={manual.name}
                onChange={setManualField("name")}
                autoComplete="off"
              />
            </div>
            <div className="field-row">
              <div className="field">
                <label className="field-label" htmlFor="manual-address">Address</label>
                <input
                  id="manual-address"
                  className="input"
                  type="text"
                  placeholder="mesh.example.workers.dev"
                  value={manual.address}
                  onChange={setManualField("address")}
                  autoComplete="off"
                  autoCapitalize="off"
                  spellCheck={false}
                />
              </div>
              <div className="field">
                <label className="field-label" htmlFor="manual-port">Port</label>
                <input
                  id="manual-port"
                  className="input tnum"
                  type="number"
                  inputMode="numeric"
                  min={1}
                  max={65535}
                  placeholder="443"
                  value={manual.port}
                  onChange={setManualField("port")}
                />
              </div>
            </div>
            <div className="field">
              <label className="field-label" htmlFor="manual-uuid">UUID</label>
              <input
                id="manual-uuid"
                className="input input-mono"
                type="text"
                placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"
                value={manual.uuid}
                onChange={setManualField("uuid")}
                autoComplete="off"
                autoCapitalize="off"
                spellCheck={false}
              />
            </div>
            <div className="field-row">
              <div className="field">
                <label className="field-label" htmlFor="manual-path">Path</label>
                <input
                  id="manual-path"
                  className="input input-mono"
                  type="text"
                  placeholder="/mesh"
                  value={manual.path}
                  onChange={setManualField("path")}
                  autoComplete="off"
                  autoCapitalize="off"
                  spellCheck={false}
                />
              </div>
              <div className="field">
                <label className="field-label" htmlFor="manual-sni">SNI <span style={{ textTransform: "none", letterSpacing: 0 }}>(optional)</span></label>
                <input
                  id="manual-sni"
                  className="input"
                  type="text"
                  placeholder="Same as address"
                  value={manual.sni}
                  onChange={setManualField("sni")}
                  autoComplete="off"
                  autoCapitalize="off"
                  spellCheck={false}
                />
              </div>
            </div>
            <div className="field">
              <label className="field-label" htmlFor="manual-host">Host header <span style={{ textTransform: "none", letterSpacing: 0 }}>(optional)</span></label>
              <input
                id="manual-host"
                className="input"
                type="text"
                placeholder="Same as address"
                value={manual.host}
                onChange={setManualField("host")}
                autoComplete="off"
                autoCapitalize="off"
                spellCheck={false}
              />
            </div>
          </>
        ) : null}

        {error ? (
          <p className="field-error" role="alert">{error}</p>
        ) : null}
      </form>
    </Sheet>
  );
}
