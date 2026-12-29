package android.util;

import java.util.Map;
import java.util.TreeMap;

/** El de las pruebas JVM no hace nada, y los extractores de Media3 guardan ahí sus pistas. */
public class SparseArray<E> implements Cloneable {
    private final TreeMap<Integer, E> all = new TreeMap<>();

    public SparseArray() {}

    public SparseArray(int capacity) {}

    public E get(int key) {
        return all.get(key);
    }

    public E get(int key, E other) {
        return all.getOrDefault(key, other);
    }

    public void put(int key, E value) {
        all.put(key, value);
    }

    public void append(int key, E value) {
        all.put(key, value);
    }

    public void remove(int key) {
        all.remove(key);
    }

    public void delete(int key) {
        all.remove(key);
    }

    public int size() {
        return all.size();
    }

    public int indexOfKey(int key) {
        return all.containsKey(key) ? all.headMap(key).size() : ~all.headMap(key).size();
    }

    public int keyAt(int index) {
        return at(index).getKey();
    }

    public E valueAt(int index) {
        return at(index).getValue();
    }

    public void clear() {
        all.clear();
    }

    private Map.Entry<Integer, E> at(int index) {
        for (Map.Entry<Integer, E> e : all.entrySet()) if (index-- == 0) return e;
        throw new ArrayIndexOutOfBoundsException();
    }
}
