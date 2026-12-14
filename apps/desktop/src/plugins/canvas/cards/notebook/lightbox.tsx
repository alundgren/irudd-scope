import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "../../../../renderer/components/ui/dialog.tsx";

export type LightboxImage = {
  src: string;
  caption: string;
};

/** Full-resolution image preview built on Scope's shared Dialog for focus trapping and Card Chat coordination. */
export function NotebookLightbox({
  image,
  onClose,
}: {
  image: LightboxImage | null;
  onClose: () => void;
}) {
  return (
    <Dialog
      open={Boolean(image)}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent className="nb-lightbox-dialog">
        <DialogHeader>
          <DialogTitle className="nb-lightbox-title">{image?.caption || "Image"}</DialogTitle>
        </DialogHeader>
        <div className="nb-lightbox-body">
          {image && (
            <img
              className="nb-lightbox-img"
              src={image.src}
              alt={image.caption || "Notebook image"}
            />
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
