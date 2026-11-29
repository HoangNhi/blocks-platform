import {
  CollectionState,
  type CollectionContentState,
} from "./CollectionState";
import { useDocumentUploads } from "../hooks/useDocumentUploads";
import { DocumentUploader } from "./DocumentUploader";
import { UploadProgressList } from "./UploadProgressList";
import { DocumentRepository } from "./DocumentRepository";

export function RepositoryFrame({
  state,
  actorId,
  collectionId,
  canAdd,
  canView,
  canDelete,
}: {
  state: CollectionContentState;
  actorId: string | null;
  collectionId: string | null;
  canAdd: boolean;
  canView: boolean;
  canDelete: boolean;
}) {
  const uploads = useDocumentUploads(actorId, collectionId, canAdd);

  if (state !== "ready") return <CollectionState state={state} />;

  return (
    <div className="grid min-w-0 gap-5">
      <DocumentUploader
        disabled={!canAdd || uploads.running}
        onFilesSelected={(files) => void uploads.enqueueFiles(files)}
      />
      <UploadProgressList
        items={uploads.items}
        onCancel={uploads.cancel}
        onClearFinished={uploads.clearFinished}
      />
      <DocumentRepository
        key={(actorId ?? "") + ":" + (collectionId ?? "")}
        actorId={actorId}
        collectionId={collectionId}
        canAdd={canAdd}
        canView={canView}
        canDelete={canDelete}
        retryDisabled={uploads.running}
        onRetry={uploads.retry}
        onReselect={uploads.restage}
      />
    </div>
  );
}
