import { useEffect, useMemo, useState } from "react";
import { request } from "../../api.js";
import { Drawer } from "../../components/Drawer.js";

interface Source {
  id?: string;
  organizationId?: string;
  label: string;
  odinTenantId: string;
  odinProjectId: string;
  repositorySlug: string;
  reporterOrigin: string;
  enabled: boolean;
}
interface Configuration {
  sources: Source[];
  repositories: Array<{ slug: string }>;
}
const blank: Source = {
  label: "",
  odinTenantId: "",
  odinProjectId: "",
  repositorySlug: "",
  reporterOrigin: "",
  enabled: true,
};

export function OdinIngestionSettings() {
  const [data, setData] = useState<Configuration>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [editor, setEditor] = useState<Source>();
  const [connection, setConnection] = useState("");
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState("asc");
  const [page, setPage] = useState(0);
  const [notice, setNotice] = useState("");
  async function load() {
    try {
      setData(await request<Configuration>("/api/odin-ingestion"));
      setError("");
    } catch (e) {
      setError(
        e instanceof Error ? e.message : "Odin sources could not be loaded.",
      );
    }
  }
  useEffect(() => {
    void load();
  }, []);
  const sources = useMemo(
    () =>
      (data?.sources ?? [])
        .filter((source) =>
          `${source.label} ${source.repositorySlug} ${source.odinProjectId}`
            .toLowerCase()
            .includes(search.toLowerCase()),
        )
        .sort(
          (a, b) => a.label.localeCompare(b.label) * (sort === "asc" ? 1 : -1),
        ),
    [data, search, sort],
  );
  async function save(rotate = false) {
    if (!editor) return;
    setBusy(true);
    setError("");
    setNotice("");
    const { id, organizationId: _organizationId, ...source } = editor;
    try {
      const result = await request<{ source: Source; token?: string }>(
        `/api/odin-ingestion/sources${id ? `/${encodeURIComponent(id)}` : ""}`,
        {
          method: id ? "PUT" : "POST",
          body: JSON.stringify(id ? { source, rotate } : source),
        },
      );
      setEditor(undefined);
      if (result.token)
        setConnection(
          JSON.stringify(
            {
              origin: location.origin,
              organizationId: result.source.organizationId,
              sourceId: result.source.id,
              token: result.token,
            },
            null,
            2,
          ),
        );
      else setNotice("Odin source saved.");
      await load();
    } catch (e) {
      setError(
        e instanceof Error ? e.message : "Odin source could not be saved.",
      );
    } finally {
      setBusy(false);
    }
  }
  function edit(source: Source) {
    setError("");
    setNotice("");
    setEditor({
      id: source.id,
      organizationId: source.organizationId,
      label: source.label,
      odinTenantId: source.odinTenantId,
      odinProjectId: source.odinProjectId,
      repositorySlug: source.repositorySlug,
      reporterOrigin: source.reporterOrigin,
      enabled: source.enabled,
    });
  }
  return (
    <section className="settings-section" style={{ display: "block" }}>
      <div className="settings-copy">
        <div>
          <h2>Odin ingestion</h2>
          <p>Route reports from an Odin project to a FaultLine repository.</p>
        </div>
      </div>
      {error && !editor && (
        <div className="callout warning" role="alert">
          {error}{" "}
          <button className="button" onClick={() => void load()}>
            Retry
          </button>
        </div>
      )}
      {notice && <p role="status">{notice}</p>}
      {data && (
        <>
          <div className="field-grid">
            <label>
              Search sources
              <input
                value={search}
                onChange={(e) => {
                  setSearch(e.target.value);
                  setPage(0);
                }}
              />
            </label>
            <label>
              Sort
              <select
                value={sort}
                onChange={(e) => {
                  setSort(e.target.value);
                  setPage(0);
                }}
              >
                <option value="asc">Name A–Z</option>
                <option value="desc">Name Z–A</option>
              </select>
            </label>
          </div>
          <button className="button primary" onClick={() => edit({ ...blank })}>
            Add Odin project
          </button>
          {sources.length === 0 && <p>No Odin projects match this view.</p>}
          {sources.slice(page * 20, page * 20 + 20).map((source) => (
            <article key={source.id} className="settings-section">
              <div className="settings-copy">
                <div>
                  <h3>{source.label}</h3>
                  <p>
                    {source.repositorySlug} ·{" "}
                    {source.enabled ? "Enabled" : "Disabled"}
                  </p>
                  <p className="muted" style={{ overflowWrap: "anywhere" }}>
                    {source.odinProjectId}
                  </p>
                </div>
              </div>
              <button className="button" onClick={() => edit(source)}>
                Edit source
              </button>
            </article>
          ))}
          <div className="button-row">
            <span>{sources.length} sources</span>
            <button
              className="button"
              disabled={page === 0}
              onClick={() => setPage(page - 1)}
            >
              Previous
            </button>
            <button
              className="button"
              disabled={(page + 1) * 20 >= sources.length}
              onClick={() => setPage(page + 1)}
            >
              Next
            </button>
          </div>
        </>
      )}
      <Drawer
        open={!!editor}
        title={editor?.id ? "Edit Odin source" : "Add Odin project"}
        onClose={() => {
          if (!busy) setEditor(undefined);
        }}
      >
        {editor && (
          <form
            className="field-grid single"
            onSubmit={(e) => {
              e.preventDefault();
              void save();
            }}
          >
            {error && (
              <p className="callout warning" role="alert">
                {error}
              </p>
            )}
            <p>
              Copy the project and tenant IDs from Bug Reporter’s FaultLine
              connection screen.
            </p>
            <label>
              Name
              <input
                required
                maxLength={120}
                value={editor.label}
                onChange={(e) =>
                  setEditor({ ...editor, label: e.target.value })
                }
              />
            </label>
            <label>
              Odin tenant ID
              <input
                required
                readOnly={!!editor.id}
                value={editor.odinTenantId}
                onChange={(e) =>
                  setEditor({ ...editor, odinTenantId: e.target.value })
                }
              />
            </label>
            <label>
              Odin project ID
              <input
                required
                readOnly={!!editor.id}
                value={editor.odinProjectId}
                onChange={(e) =>
                  setEditor({ ...editor, odinProjectId: e.target.value })
                }
              />
            </label>
            <label>
              Repository
              <select
                required
                value={editor.repositorySlug}
                onChange={(e) =>
                  setEditor({ ...editor, repositorySlug: e.target.value })
                }
              >
                <option value="">Choose a repository</option>
                {data?.repositories.map((repo) => (
                  <option key={repo.slug}>{repo.slug}</option>
                ))}
              </select>
            </label>
            <label>
              Bug Reporter origin
              <input
                required
                type="url"
                readOnly={!!editor.id}
                placeholder="https://bugs.example.com"
                value={editor.reporterOrigin}
                onChange={(e) =>
                  setEditor({ ...editor, reporterOrigin: e.target.value })
                }
              />
            </label>
            <label className="settings-toggle">
              <input
                type="checkbox"
                checked={editor.enabled}
                onChange={(e) =>
                  setEditor({ ...editor, enabled: e.target.checked })
                }
              />
              Accept reports
            </label>
            <button className="button primary" disabled={busy} type="submit">
              Save source
            </button>
            {editor.id && (
              <details>
                <summary>Replace connection key</summary>
                <p>
                  The old key stops working immediately. Reconnect Bug Reporter
                  with the replacement.
                </p>
                <button
                  className="button"
                  type="button"
                  disabled={busy}
                  onClick={() => void save(true)}
                >
                  Replace key and save
                </button>
              </details>
            )}
          </form>
        )}
      </Drawer>
      <Drawer
        open={!!connection}
        title="Connect Bug Reporter"
        onClose={() => setConnection("")}
      >
        <p>
          Copy these details into the project’s FaultLine connection in Bug
          Reporter. This key is shown once.
        </p>
        <div className="field-grid single">
          <label>
            Connection details
            <textarea
              readOnly
              rows={10}
              value={connection}
              style={{ width: "100%" }}
            />
          </label>
        </div>
        <button
          className="button primary"
          onClick={() => {
            navigator.clipboard
              .writeText(connection)
              .then(() => setNotice("Connection details copied."))
              .catch(() =>
                setNotice("Select and copy the connection details above."),
              );
          }}
        >
          Copy connection
        </button>
        {notice && <p role="status">{notice}</p>}
      </Drawer>
    </section>
  );
}
