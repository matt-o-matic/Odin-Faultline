import type {
  GitHubRepositorySummary,
  RepositoryCheckoutState,
} from "@faultline/contracts";
import { FolderGit2 } from "lucide-react";
import { useState } from "react";
import { cloneRepositoryCheckout } from "../../api.js";
import { Dialog } from "../../components/Dialog.js";

export function CloneDestinationDialog({
  repository,
  stationId,
  sourceFolders,
  expectedRevisionId,
  onClose,
  onCloned,
}: {
  repository: GitHubRepositorySummary;
  stationId: string;
  sourceFolders: string[];
  expectedRevisionId: string;
  onClose(): void;
  onCloned(checkout: RepositoryCheckoutState): void | Promise<void>;
}) {
  const [destinationRoot, setDestinationRoot] = useState(
    sourceFolders[0] ?? "",
  );
  const [cloning, setCloning] = useState(false);
  const [error, setError] = useState<string>();
  const repositoryName = repository.slug.split("/").at(-1) ?? repository.slug;
  const separator =
    destinationRoot.includes("\\") && !destinationRoot.includes("/")
      ? "\\"
      : "/";

  const clone = async () => {
    if (!destinationRoot) return;
    setCloning(true);
    setError(undefined);
    try {
      const checkout = await cloneRepositoryCheckout({
        stationId,
        repositorySlug: repository.slug,
        destinationRoot,
      }, expectedRevisionId);
      await onCloned(checkout);
    } catch (caught) {
      setError(
        caught instanceof Error ? caught.message : "Repository clone failed",
      );
      setCloning(false);
    }
  };

  return (
    <Dialog
      open
      title="Choose clone destination"
      description={`${repository.slug} is assigned to this station, but no existing checkout was found.`}
      onClose={onClose}
    >
      {sourceFolders.length === 0
        ? (
          <div className="callout warning">
            <p>
              This station has no configured source folders. Add one to the
              station&apos;s desired state before cloning.
            </p>
          </div>
        )
        : (
          <>
            <label className="dialog-field">
              Source folder
              <select
                value={destinationRoot}
                onChange={(event) => setDestinationRoot(event.target.value)}
              >
                {sourceFolders.map((folder) => (
                  <option key={folder} value={folder}>{folder}</option>
                ))}
              </select>
            </label>
            <div className="clone-preview">
              <FolderGit2 size={18} />
              <span>
                <small>New checkout</small>
                <code>
                  {destinationRoot}
                  {destinationRoot.endsWith("/")
                      || destinationRoot.endsWith("\\")
                    ? ""
                    : separator}
                  {repositoryName}
                </code>
              </span>
            </div>
          </>
        )}
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="dialog-actions">
        <button
          className="button secondary"
          disabled={cloning}
          onClick={onClose}
        >
          Cancel
        </button>
        <button
          className="button primary"
          disabled={cloning || !destinationRoot}
          onClick={() => void clone()}
        >
          <FolderGit2 size={16} />
          Clone repository
        </button>
      </div>
    </Dialog>
  );
}
