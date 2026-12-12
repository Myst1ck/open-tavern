export default function CreateTaleCard({ onCreate }: { onCreate: () => void }) {
  return (
    <section className="panel tales-panel create-tale-panel" aria-label="Create new tale">
      <button
        type="button"
        className="tale-row create-tale-card"
        onClick={onCreate}
      >
        <span className="tale-info">
          <span className="tale-eyebrow">New adventure</span>
          <span className="tale-title">Create new tale</span>
          <span className="tale-meta muted">
            Shape a world, forge a hero, begin the story.
          </span>
        </span>
      </button>
    </section>
  );
}
