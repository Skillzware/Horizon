// Where the agent appears (the panel's "Where I appear"): 'drop' (the capsule at the top of the screen, on every
// desktop) or, with a notched screen (a Mac), 'spread' (widening out of the notch); without one, 'spread' is the
// capsule. 'off' (beside the cursor) went with the roaming companion: pickNotch still names it, but sidekick's
// notchMode maps it to 'drop', so the island is never off. See showcase/roamies/notch.js.
export const pickNotch = ({ notchScreen, pick }) => (pick === 'drop' || (pick === 'spread' && !notchScreen) ? 'drop' : pick === 'spread' ? 'spread' : 'off');
