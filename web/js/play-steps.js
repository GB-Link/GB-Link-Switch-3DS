// The numbered steps of a card, with the one the players are at marked while something runs.

/**
 * holder: the card's step lists (ol) and `box`, the live view: { headline, hint, tone }, already drawn by the caller.
 * list: which of the lists shows (data-list), the first when left out. at: the step being done, from 0, or -1 while nothing runs.
 * live: whether the box has something to say. It then stands in that step, in place of the step's own text.
 */
export function drawPlaySteps(holder, box, { list = null, at = -1, live = false } = {}) {
    const lists = [...holder.querySelectorAll(':scope > ol')];
    const shown = lists.find((each) => each.dataset.list === list) ?? lists[0];
    for (const each of lists) each.hidden = each !== shown;
    const items = [...shown.children].filter((item) => !item.hidden);
    const now = at < 0 ? null : items[Math.min(at, items.length - 1)];
    shown.classList.toggle('running', Boolean(now));
    items.forEach((item, index) => {
        item.className = item === now ? `current${live ? ' live' : ''}` : now && index < items.indexOf(now) ? 'done' : '';
        if (item === now) item.setAttribute('aria-current', 'step');
        else item.removeAttribute('aria-current');
    });
    const place = now?.firstElementChild ?? holder;
    if (box.parentElement !== place) {
        if (now) place.append(box);
        else place.prepend(box);
    }
    box.hidden = !live;
}
