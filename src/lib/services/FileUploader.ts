import { isTauri } from '$lib/platform/runtime';
import { open } from '@tauri-apps/plugin-dialog';

export class FileUploader {
	/**
	 * Prompts the user to select files. On desktop, uses native dialog.
	 * On web, uses an HTML input element and uploads the files to the backend.
	 * @returns Array of file paths (local paths on desktop, server temporary paths on web)
	 */
	static async selectAndUploadAssets(
		multiple: boolean = true,
		accept: string = 'video/*,audio/*,image/*'
	): Promise<string[]> {
		if (isTauri) {
			const result = await open({
				multiple,
				directory: false
			});
			if (!result) return [];
			// In multiple mode, result is an array of strings
			return Array.isArray(result) ? result : [result];
		}

		// Web Safari fallback
		return new Promise((resolve) => {
			const input = document.createElement('input');
			input.type = 'file';
			input.multiple = multiple;
			input.accept = accept;
			
			// Some browsers fire change immediately after selection
			input.onchange = async () => {
				const files = Array.from(input.files || []);
				if (files.length === 0) {
					resolve([]);
					return;
				}

				try {
					const formData = new FormData();
					files.forEach((f) => formData.append('file', f));

					const response = await fetch('/api/upload', {
						method: 'POST',
						body: formData
					});

					if (!response.ok) {
						console.error('Upload failed with status', response.status);
						resolve([]);
						return;
					}

					const data = await response.json();
					const paths = (data.files || []).map((f: any) => f.filepath);
					resolve(paths);
				} catch (err) {
					console.error('Error uploading files:', err);
					resolve([]);
				}
			};

			// Handle cancellation - difficult in web, but we try
			input.oncancel = () => {
				resolve([]);
			};

			input.click();
		});
	}
}
