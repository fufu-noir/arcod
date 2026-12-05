let owners = 0;
let restore: (() => void) | undefined;

/** Only the last open overlay restores the page's original scroll styles. */
export function lockPageScroll(): () => void {
    if (owners === 0) {
        const body = document.body;
        const root = document.documentElement;
        const previous = { bodyOverflow: body.style.overflow, rootOverflow: root.style.overflow, paddingRight: body.style.paddingRight };
        const scrollbarWidth = Math.max(0, window.innerWidth - root.clientWidth);
        if (scrollbarWidth) {
            body.style.paddingRight = `${(parseFloat(getComputedStyle(body).paddingRight) || 0) + scrollbarWidth}px`;
        }
        body.style.overflow = 'hidden';
        root.style.overflow = 'hidden';
        restore = () => {
            body.style.overflow = previous.bodyOverflow;
            body.style.paddingRight = previous.paddingRight;
            root.style.overflow = previous.rootOverflow;
        };
    }
    owners++;
    let released = false;
    return () => {
        if (released) return;
        released = true;
        if (--owners === 0) {
            restore?.();
            restore = undefined;
        }
    };
}
