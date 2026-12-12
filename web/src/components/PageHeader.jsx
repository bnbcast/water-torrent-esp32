export default function PageHeader({
  title,
  onBack,
  backLabel = '← Dashboard',
  envLabel = null,
  children = null,
}) {
  return (
    <header className="tp-header">
      <button type="button" className="pill-btn small" onClick={onBack}>
        {backLabel}
      </button>
      <h1 className="tp-title" tabIndex={-1}>
        {title}
      </h1>
      {envLabel && (
        <span className={`env-badge${envLabel === 'PROD' ? ' prod' : ''}`}>{envLabel}</span>
      )}
      {children}
    </header>
  );
}
