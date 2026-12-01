# Writing data

As you type, data files are checked with the same nac-validate checks as CI: errors in each file, and errors that only show once all files are merged, such as references to names that aren't defined.

- **Completion** of keys and values, required keys first. In a new list item, one entry inserts all its required keys.
- **Hover** for a key's type, limits, allowed values and default. For a key set in several files, it says which value is kept once they're merged. On a map's first line, it lists the defaults of the keys the map doesn't set.
- **Quick fixes** for misspelt keys, values and names, and missing required keys.
- **F12** goes to the definition of a name, **Shift+F12** finds its usages, **F2** renames it in every file. Names that refer to items are highlighted differently from other strings.
- **Ctrl+T** (**Cmd+T**) finds devices, VRFs, interfaces and other named items in all data files.
- **Code lenses** count the references of named items.

**NAC: Show Effective Value** opens the value at the cursor once all files are merged, with the defaults of the keys it doesn't set.
