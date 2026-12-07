export function trimHistory(container, maximumItems, onRemove = () => {}) {
  if (!Number.isSafeInteger(maximumItems) || maximumItems < 0) {
    throw new RangeError('History limit must be a non-negative safe integer.');
  }
  while (container.children.length > maximumItems) {
    const oldest = container.lastElementChild;
    if (!oldest) return;
    onRemove(oldest);
    oldest.remove();
  }
}
