/**
 * Copyright (c) 2006-2024, JGraph Holdings Ltd
 * Copyright (c) 2006-2024, draw.io AG
 */
// null'ing of global vars need to be after init.js
window.ICONSEARCH_PATH = null;
window.ICON_SERVICE_PATH = null;

// D1 workspace: File > Save to workspace / Open from workspace.
// Loaded on demand because this file runs before the editor UI exists.
(function()
{
	if (window.EditorUi == null)
	{
		return;
	}

	var originalInit = EditorUi.prototype.init;
	var scriptRequested = false;

	EditorUi.prototype.init = function()
	{
		originalInit.apply(this, arguments);

		var ui = this;

		if (window.D1Workspace != null)
		{
			window.D1Workspace.install(ui);
			return;
		}

		if (!scriptRequested)
		{
			scriptRequested = true;

			mxscript('js/d1-workspace.js', function()
			{
				if (window.D1Workspace != null)
				{
					window.D1Workspace.install(ui);
				}
			});
		}
	};
})();
